/**
 * Transaction mempool for Raijin.
 *
 * Accepts transactions, validates signatures, deduplicates by sender+nonce,
 * orders by fee for block building, and evicts lowest-fee transactions when full.
 */

import type { Transaction } from '@johnhenry/raijin-core'
import { toHex } from '@johnhenry/raijin-core'
import type { MempoolConfig, MempoolEvents, FeeExtractor, GossipTransport, TransactionVerifier } from './types.js'
import { defaultFeeExtractor, orderByFee } from './ordering.js'

/** Unique key for a transaction: sender hex + nonce. */
function txKey(tx: Transaction): string {
  return `${toHex(tx.from)}:${tx.nonce}`
}

export class Mempool {
  #txs = new Map<string, Transaction>()
  #maxSize: number
  #verifier: TransactionVerifier
  #feeExtractor: FeeExtractor
  #gossip: GossipTransport | null
  #senderNonces = new Map<string, Set<bigint>>() // sender hex → set of nonces seen

  // ── Event handlers ──
  #onAccepted: ((tx: Transaction) => void)[] = []
  #onDropped: ((tx: Transaction, reason: string) => void)[] = []

  constructor(config: MempoolConfig) {
    this.#maxSize = config.maxSize ?? 4096
    this.#verifier = config.verifier
    this.#feeExtractor = config.feeExtractor ?? defaultFeeExtractor
    this.#gossip = config.gossip ?? null
  }

  /** Submit a transaction to the mempool. Returns true if accepted. */
  async submit(tx: Transaction): Promise<boolean> {
    const key = txKey(tx)

    // Duplicate check (same sender + same nonce)
    if (this.#txs.has(key)) {
      this.#emitDropped(tx, 'duplicate')
      return false
    }

    // Signature verification
    const valid = await this.#verifier(tx)
    if (!valid) {
      this.#emitDropped(tx, 'invalid-signature')
      return false
    }

    // Another submit for this sender+nonce may have been accepted while we
    // were verifying. Nothing from here to the insert below may await.
    if (this.#txs.has(key)) {
      this.#emitDropped(tx, 'duplicate')
      return false
    }

    // If at capacity, check if this tx has higher fee than the lowest
    if (this.#txs.size >= this.#maxSize) {
      const evicted = this.#evictLowest(tx)
      if (!evicted) {
        this.#emitDropped(tx, 'pool-full')
        return false
      }
    }

    // Accept
    this.#txs.set(key, tx)
    this.#trackNonce(tx)
    this.#emitAccepted(tx)

    // Gossip to peers
    if (this.#gossip) {
      this.#gossip.broadcast(tx)
    }

    return true
  }

  /** Remove a transaction (e.g., after inclusion in a block). */
  remove(tx: Transaction): boolean {
    const key = txKey(tx)
    const existed = this.#txs.delete(key)
    if (existed) {
      this.#untrackNonce(tx)
    }
    return existed
  }

  /** Remove multiple transactions by sender+nonce pairs. */
  removeBatch(txs: Transaction[]): number {
    let count = 0
    for (const tx of txs) {
      if (this.remove(tx)) count++
    }
    return count
  }

  /**
   * Drop every pending transaction from `sender` whose nonce is strictly
   * less than `currentNonce` — i.e., already consumed on-chain, whether or
   * not this mempool ever saw the specific block that consumed it.
   *
   * `removeBatch` (used after a block is finalized locally, or after a
   * state sync import) only prunes the exact transactions named by a known
   * block's transaction list. That's insufficient after
   * `ValidatorNode.importSyncState` adopts a snapshot: only the *latest*
   * imported block's own transactions are known individually, but the
   * imported state may reflect many earlier blocks this node never saw, and
   * senders included in any of those still have older, now-already-included
   * transactions sitting in the mempool (raijin#51 — up to 194 of 196
   * pending transactions survived an import in the issue's repro because
   * only the latest block's list was pruned). Checking the account's own
   * nonce, rather than trying to reconstruct exactly which past
   * transactions were included, catches all of them in one pass regardless
   * of how many blocks this node fell behind by. Returns the count removed.
   */
  pruneBelowNonce(sender: Uint8Array, currentNonce: bigint): number {
    const senderHex = toHex(sender)
    const nonces = this.#senderNonces.get(senderHex)
    if (!nonces) return 0

    let count = 0
    for (const nonce of [...nonces]) {
      if (nonce < currentNonce) {
        const tx = this.#txs.get(`${senderHex}:${nonce}`)
        if (tx && this.remove(tx)) count++
      }
    }
    return count
  }

  /** Get all pending transactions, ordered by fee (highest first). */
  pending(): Transaction[] {
    return orderByFee([...this.#txs.values()], this.#feeExtractor)
  }

  /** Get pending transactions filtered for a specific proposer's block.
   *  Returns fee-ordered transactions, respecting per-sender nonce ordering. */
  pendingForProposer(limit?: number): Transaction[] {
    const ordered = this.pending()
    if (limit !== undefined && limit < ordered.length) {
      return ordered.slice(0, limit)
    }
    return ordered
  }

  /** Current number of transactions in the pool. */
  get size(): number {
    return this.#txs.size
  }

  /**
   * Cheap backpressure check, no signature verification: could `tx` plausibly
   * be admitted right now? True while the pool has room, or when `tx` pays a
   * strictly higher fee than the lowest-fee pending transaction (which
   * `submit` would evict). Lets a caller shed load before paying for a
   * verify it would just throw away.
   */
  hasCapacityFor(tx: Transaction): boolean {
    if (this.#txs.size < this.#maxSize) return true
    const incoming = this.#feeExtractor(tx)
    for (const pooled of this.#txs.values()) {
      if (this.#feeExtractor(pooled) < incoming) return true
    }
    return false
  }

  /** Whether a transaction with the given sender+nonce exists. */
  has(tx: Transaction): boolean {
    return this.#txs.has(txKey(tx))
  }

  /** Check if a nonce has been seen for a sender. */
  hasNonce(sender: Uint8Array, nonce: bigint): boolean {
    const senderHex = toHex(sender)
    return this.#senderNonces.get(senderHex)?.has(nonce) ?? false
  }

  /** Register a callback for accepted transactions. */
  onAccepted(handler: (tx: Transaction) => void): void {
    this.#onAccepted.push(handler)
  }

  /** Register a callback for dropped transactions. */
  onDropped(handler: (tx: Transaction, reason: string) => void): void {
    this.#onDropped.push(handler)
  }

  // ── Private ──

  #trackNonce(tx: Transaction): void {
    const senderHex = toHex(tx.from)
    if (!this.#senderNonces.has(senderHex)) {
      this.#senderNonces.set(senderHex, new Set())
    }
    this.#senderNonces.get(senderHex)!.add(tx.nonce)
  }

  #untrackNonce(tx: Transaction): void {
    const senderHex = toHex(tx.from)
    const nonces = this.#senderNonces.get(senderHex)
    if (nonces) {
      nonces.delete(tx.nonce)
      if (nonces.size === 0) this.#senderNonces.delete(senderHex)
    }
  }

  /** Try to evict the lowest-fee transaction to make room.
   *  Returns true if eviction succeeded (new tx has higher fee). */
  #evictLowest(incoming: Transaction): boolean {
    const all = [...this.#txs.values()]
    // Find the lowest-fee tx
    let lowestFee = this.#feeExtractor(all[0])
    let lowestKey = txKey(all[0])
    let lowestTx = all[0]

    for (let i = 1; i < all.length; i++) {
      const fee = this.#feeExtractor(all[i])
      if (fee < lowestFee) {
        lowestFee = fee
        lowestKey = txKey(all[i])
        lowestTx = all[i]
      }
    }

    const incomingFee = this.#feeExtractor(incoming)
    if (incomingFee <= lowestFee) {
      return false // Incoming tx doesn't beat the lowest
    }

    // Evict
    this.#txs.delete(lowestKey)
    this.#untrackNonce(lowestTx)
    this.#emitDropped(lowestTx, 'evicted')
    return true
  }

  #emitAccepted(tx: Transaction): void {
    for (const h of this.#onAccepted) h(tx)
  }

  #emitDropped(tx: Transaction, reason: string): void {
    for (const h of this.#onDropped) h(tx, reason)
  }
}
