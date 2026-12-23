import { describe, it, expect, beforeEach } from 'vitest'
import type { Block, Transaction } from '@johnhenry/raijin-core'
import { InMemoryStateStore, StateMachine } from '@johnhenry/raijin-core'
import { Mempool } from '../src/mempool.js'
import { orderByFee, defaultFeeExtractor } from '../src/ordering.js'
import type { GossipTransport, TransactionVerifier } from '../src/types.js'

// ── Helpers ──

/** Always-valid verifier. */
const validVerifier: TransactionVerifier = async () => true

/** Always-invalid verifier. */
const invalidVerifier: TransactionVerifier = async () => false

/** Encode a fee as an 8-byte big-endian value in tx.data[1..9], leaving
 *  tx.data[0] free for the tx type byte (matches `defaultFeeExtractor`'s
 *  convention — see packages/mempool/src/ordering.ts). */
function encodeFee(fee: bigint, typeByte = 0): Uint8Array {
  const bytes = new Uint8Array(9)
  bytes[0] = typeByte
  let val = fee
  for (let i = 8; i >= 1; i--) {
    bytes[i] = Number(val & 0xffn)
    val >>= 8n
  }
  return bytes
}

/** Create a test transaction with configurable fields. */
function makeTx(opts: {
  sender?: number
  nonce?: bigint
  fee?: bigint
  value?: bigint
}): Transaction {
  const sender = new Uint8Array(32)
  sender[0] = opts.sender ?? 1
  return {
    from: sender,
    nonce: opts.nonce ?? 0n,
    to: new Uint8Array(32),
    value: opts.value ?? 0n,
    data: encodeFee(opts.fee ?? 100n),
    signature: new Uint8Array(64),
    chainId: 1n,
  }
}

describe('Mempool', () => {
  let pool: Mempool

  beforeEach(() => {
    pool = new Mempool({ verifier: validVerifier })
  })

  describe('submit', () => {
    it('accepts a valid transaction', async () => {
      const tx = makeTx({ sender: 1, nonce: 0n })
      const accepted = await pool.submit(tx)
      expect(accepted).toBe(true)
      expect(pool.size).toBe(1)
    })

    it('rejects a transaction with invalid signature', async () => {
      const pool = new Mempool({ verifier: invalidVerifier })
      const tx = makeTx({ sender: 1, nonce: 0n })
      const accepted = await pool.submit(tx)
      expect(accepted).toBe(false)
      expect(pool.size).toBe(0)
    })

    it('rejects duplicate sender+nonce', async () => {
      const tx1 = makeTx({ sender: 1, nonce: 0n, fee: 100n })
      const tx2 = makeTx({ sender: 1, nonce: 0n, fee: 200n })
      await pool.submit(tx1)
      const accepted = await pool.submit(tx2)
      expect(accepted).toBe(false)
      expect(pool.size).toBe(1)
    })

    it('accepts different nonces from same sender', async () => {
      const tx1 = makeTx({ sender: 1, nonce: 0n })
      const tx2 = makeTx({ sender: 1, nonce: 1n })
      await pool.submit(tx1)
      await pool.submit(tx2)
      expect(pool.size).toBe(2)
    })

    it('accepts same nonce from different senders', async () => {
      const tx1 = makeTx({ sender: 1, nonce: 0n })
      const tx2 = makeTx({ sender: 2, nonce: 0n })
      await pool.submit(tx1)
      await pool.submit(tx2)
      expect(pool.size).toBe(2)
    })
  })

  describe('concurrent submit', () => {
    it('accepts only one of two transactions for one sender+nonce', async () => {
      const release: (() => void)[] = []
      const gossiped: Transaction[] = []
      const pool = new Mempool({
        verifier: () => new Promise<boolean>((resolve) => release.push(() => resolve(true))),
        gossip: { broadcast: (tx) => { gossiped.push(tx) } },
      })
      const accepted: Transaction[] = []
      const dropped: [Transaction, string][] = []
      pool.onAccepted((tx) => accepted.push(tx))
      pool.onDropped((tx, reason) => dropped.push([tx, reason]))

      const first = makeTx({ sender: 1, nonce: 0n, fee: 100n })
      const second = makeTx({ sender: 1, nonce: 0n, fee: 1n })
      const results = [pool.submit(first), pool.submit(second)]
      release[0]()
      await results[0]
      release[1]()

      expect(await Promise.all(results)).toEqual([true, false])
      expect(pool.pending()).toEqual([first])
      expect(accepted).toEqual([first])
      expect(gossiped).toEqual([first])
      expect(dropped).toEqual([[second, 'duplicate']])
    })
  })

  describe('remove', () => {
    it('removes an existing transaction', async () => {
      const tx = makeTx({ sender: 1, nonce: 0n })
      await pool.submit(tx)
      expect(pool.remove(tx)).toBe(true)
      expect(pool.size).toBe(0)
    })

    it('returns false for non-existent transaction', () => {
      const tx = makeTx({ sender: 1, nonce: 0n })
      expect(pool.remove(tx)).toBe(false)
    })

    it('removeBatch removes multiple transactions', async () => {
      const tx1 = makeTx({ sender: 1, nonce: 0n })
      const tx2 = makeTx({ sender: 2, nonce: 0n })
      const tx3 = makeTx({ sender: 3, nonce: 0n })
      await pool.submit(tx1)
      await pool.submit(tx2)
      await pool.submit(tx3)
      const removed = pool.removeBatch([tx1, tx3])
      expect(removed).toBe(2)
      expect(pool.size).toBe(1)
    })
  })

  describe('ordering', () => {
    it('pending() returns transactions ordered by fee descending', async () => {
      const txLow = makeTx({ sender: 1, nonce: 0n, fee: 10n })
      const txMid = makeTx({ sender: 2, nonce: 0n, fee: 50n })
      const txHigh = makeTx({ sender: 3, nonce: 0n, fee: 100n })
      await pool.submit(txLow)
      await pool.submit(txMid)
      await pool.submit(txHigh)

      const pending = pool.pending()
      expect(pending.length).toBe(3)
      expect(defaultFeeExtractor(pending[0])).toBe(100n)
      expect(defaultFeeExtractor(pending[1])).toBe(50n)
      expect(defaultFeeExtractor(pending[2])).toBe(10n)
    })

    it('tie-breaks by nonce ascending', () => {
      const tx1 = makeTx({ sender: 1, nonce: 5n, fee: 100n })
      const tx2 = makeTx({ sender: 2, nonce: 1n, fee: 100n })
      const sorted = orderByFee([tx1, tx2], defaultFeeExtractor)
      expect(sorted[0].nonce).toBe(1n)
      expect(sorted[1].nonce).toBe(5n)
    })

    it('fee bytes do not collide with the tx type byte at data[0]', () => {
      // A tx that follows the documented fee convention (fee packed into
      // tx.data) must not corrupt tx.data[0], which StateMachine reads as
      // the transaction type discriminant.
      const TRANSFER_TYPE = 0x01
      const fee = 12345n
      const tx: Transaction = {
        from: new Uint8Array(32),
        nonce: 0n,
        to: new Uint8Array(32),
        value: 0n,
        data: encodeFee(fee, TRANSFER_TYPE),
        signature: new Uint8Array(64),
        chainId: 1n,
      }

      // The type byte survives untouched...
      expect(tx.data[0]).toBe(TRANSFER_TYPE)
      // ...and the fee extractor still reads the correct fee.
      expect(defaultFeeExtractor(tx)).toBe(fee)
    })

    it('keeps a sender\'s own transactions in nonce order even when a higher-nonce tx outbids a lower one', () => {
      // Sender 1 has nonce 0 pending at a low fee, and then submits nonce 1
      // at a much higher fee (wanting THAT transfer prioritized). A flat fee
      // sort would place sender 1's nonce-1 tx (fee 1000) ahead of its own
      // nonce-0 tx (fee 1) -- but the state machine can never actually
      // execute nonce 1 before nonce 0, so that ordering is not just
      // suboptimal, it's unexecutable (see the end-to-end test below).
      const s1n0 = makeTx({ sender: 1, nonce: 0n, fee: 1n })
      const s1n1 = makeTx({ sender: 1, nonce: 1n, fee: 1000n })
      const s2n0 = makeTx({ sender: 2, nonce: 0n, fee: 500n })

      const ordered = orderByFee([s1n0, s1n1, s2n0], defaultFeeExtractor)

      // Sender 1's HEAD (nonce 0, fee 1) competes on fee against sender 2's
      // head and loses -- but sender 1's nonce-1 tx never jumps ahead of its
      // own nonce-0 tx despite its huge fee advantage.
      expect(ordered).toEqual([s2n0, s1n0, s1n1])
    })

    it('tie-breaks by nonce ascending across senders\' heads, same as before', () => {
      // Same case the old flat-sort tie-break covered: two senders, one tx
      // each, equal fee. Still true when heads (not a flat list) are what's
      // being compared.
      const tx1 = makeTx({ sender: 1, nonce: 5n, fee: 100n })
      const tx2 = makeTx({ sender: 2, nonce: 1n, fee: 100n })
      const sorted = orderByFee([tx1, tx2], defaultFeeExtractor)
      expect(sorted[0].nonce).toBe(1n)
      expect(sorted[1].nonce).toBe(5n)
    })

    it('end-to-end: a sender outbidding their own pending tx no longer causes a nonce-mismatch revert', async () => {
      // Reproduces the bug report shape directly against the state machine:
      // two DIFFERENT transactions from one sender (nonce 0 and nonce 1 --
      // not a same-nonce replace, which the mempool already rejects as a
      // duplicate), where the later one bids far more. Before the fix,
      // pendingForProposer() could hand a block builder nonce 1 ahead of
      // nonce 0, and applying that block reverted nonce 1 with "nonce
      // mismatch: expected 0, got 1" even though both transactions were
      // individually valid.
      const pool = new Mempool({ verifier: validVerifier })
      const low = makeTx({ sender: 7, nonce: 0n, fee: 1n })
      const high = makeTx({ sender: 7, nonce: 1n, fee: 1000n })

      expect(await pool.submit(low)).toBe(true)
      expect(await pool.submit(high)).toBe(true)
      expect(pool.size).toBe(2)

      const block: Block = {
        header: {
          number: 1n,
          parentHash: new Uint8Array(32),
          stateRoot: new Uint8Array(32),
          txRoot: new Uint8Array(32),
          receiptRoot: new Uint8Array(32),
          timestamp: Date.now(),
          proposer: new Uint8Array(32),
        },
        transactions: pool.pendingForProposer(),
        signatures: [],
      }

      const store = new InMemoryStateStore()
      const sm = new StateMachine(store, { verify: async () => true })
      const receipts = await sm.applyBlock(block)

      expect(receipts).toHaveLength(2)
      expect(receipts.every((r) => r.status === 'success')).toBe(true)
      expect(receipts.some((r) => r.revertReason?.includes('nonce mismatch'))).toBe(false)
    })
  })

  describe('pendingForProposer', () => {
    it('returns limited number of transactions', async () => {
      for (let i = 0; i < 5; i++) {
        await pool.submit(makeTx({ sender: i + 1, nonce: 0n, fee: BigInt(i * 10) }))
      }
      const batch = pool.pendingForProposer(3)
      expect(batch.length).toBe(3)
      // Should be the top-3 by fee
      expect(defaultFeeExtractor(batch[0])).toBe(40n)
      expect(defaultFeeExtractor(batch[1])).toBe(30n)
      expect(defaultFeeExtractor(batch[2])).toBe(20n)
    })
  })

  describe('eviction', () => {
    it('evicts lowest-fee tx when pool is full', async () => {
      const smallPool = new Mempool({ verifier: validVerifier, maxSize: 2 })
      await smallPool.submit(makeTx({ sender: 1, nonce: 0n, fee: 10n }))
      await smallPool.submit(makeTx({ sender: 2, nonce: 0n, fee: 20n }))
      // Pool is full. Submit higher-fee tx.
      const accepted = await smallPool.submit(makeTx({ sender: 3, nonce: 0n, fee: 30n }))
      expect(accepted).toBe(true)
      expect(smallPool.size).toBe(2)
      // The 10n-fee tx should have been evicted
      const pending = smallPool.pending()
      const fees = pending.map(defaultFeeExtractor)
      expect(fees).toEqual([30n, 20n])
    })

    it('rejects tx when pool is full and fee is too low', async () => {
      const smallPool = new Mempool({ verifier: validVerifier, maxSize: 2 })
      await smallPool.submit(makeTx({ sender: 1, nonce: 0n, fee: 20n }))
      await smallPool.submit(makeTx({ sender: 2, nonce: 0n, fee: 30n }))
      const accepted = await smallPool.submit(makeTx({ sender: 3, nonce: 0n, fee: 10n }))
      expect(accepted).toBe(false)
      expect(smallPool.size).toBe(2)
    })
  })

  describe('events', () => {
    it('emits onAccepted when a transaction is accepted', async () => {
      const accepted: Transaction[] = []
      pool.onAccepted((tx) => accepted.push(tx))

      await pool.submit(makeTx({ sender: 1, nonce: 0n }))
      expect(accepted.length).toBe(1)
    })

    it('emits onDropped with reason for rejected transactions', async () => {
      const dropped: Array<{ tx: Transaction; reason: string }> = []
      pool.onDropped((tx, reason) => dropped.push({ tx, reason }))

      const tx1 = makeTx({ sender: 1, nonce: 0n })
      const tx2 = makeTx({ sender: 1, nonce: 0n }) // duplicate
      await pool.submit(tx1)
      await pool.submit(tx2)

      expect(dropped.length).toBe(1)
      expect(dropped[0].reason).toBe('duplicate')
    })

    it('emits onDropped with invalid-signature reason', async () => {
      const pool = new Mempool({ verifier: invalidVerifier })
      const dropped: string[] = []
      pool.onDropped((_, reason) => dropped.push(reason))

      await pool.submit(makeTx({ sender: 1, nonce: 0n }))
      expect(dropped).toEqual(['invalid-signature'])
    })
  })

  describe('gossip', () => {
    it('broadcasts accepted transactions via gossip transport', async () => {
      const broadcasted: Transaction[] = []
      const gossip: GossipTransport = {
        broadcast: (tx) => broadcasted.push(tx),
      }
      const pool = new Mempool({ verifier: validVerifier, gossip })

      await pool.submit(makeTx({ sender: 1, nonce: 0n }))
      expect(broadcasted.length).toBe(1)
    })

    it('does not broadcast rejected transactions', async () => {
      const broadcasted: Transaction[] = []
      const gossip: GossipTransport = {
        broadcast: (tx) => broadcasted.push(tx),
      }
      const pool = new Mempool({ verifier: invalidVerifier, gossip })

      await pool.submit(makeTx({ sender: 1, nonce: 0n }))
      expect(broadcasted.length).toBe(0)
    })
  })

  describe('nonce tracking', () => {
    it('tracks nonces per sender', async () => {
      const tx = makeTx({ sender: 1, nonce: 42n })
      await pool.submit(tx)
      expect(pool.hasNonce(tx.from, 42n)).toBe(true)
      expect(pool.hasNonce(tx.from, 0n)).toBe(false)
    })

    it('untracks nonce on remove', async () => {
      const tx = makeTx({ sender: 1, nonce: 42n })
      await pool.submit(tx)
      pool.remove(tx)
      expect(pool.hasNonce(tx.from, 42n)).toBe(false)
    })
  })

  // Issue #51: `removeBatch` (used after a state-sync import) only prunes
  // the exact transactions a known block names. That's insufficient after
  // `ValidatorNode.importSyncState` adopts a snapshot spanning many blocks
  // this node never saw individually -- only the LATEST one's own
  // transactions are known. `pruneBelowNonce` catches everything a sender's
  // on-chain nonce says is already included, regardless of how many blocks
  // this node fell behind by.
  describe('pruneBelowNonce (issue #51)', () => {
    it('removes every pending tx from a sender whose nonce is below the given nonce', async () => {
      const sender = new Uint8Array(32)
      sender[0] = 9
      const tx0 = makeTx({ sender: 9, nonce: 0n })
      const tx1 = makeTx({ sender: 9, nonce: 1n })
      const tx2 = makeTx({ sender: 9, nonce: 2n })
      await pool.submit(tx0)
      await pool.submit(tx1)
      await pool.submit(tx2)
      expect(pool.size).toBe(3)

      // The account's on-chain nonce is now 2 -- nonces 0 and 1 have been
      // consumed (by blocks this mempool may never have seen individually),
      // nonce 2 has not.
      const removed = pool.pruneBelowNonce(sender, 2n)

      expect(removed).toBe(2)
      expect(pool.has(tx0)).toBe(false)
      expect(pool.has(tx1)).toBe(false)
      expect(pool.has(tx2)).toBe(true)
      expect(pool.size).toBe(1)
    })

    it('does not touch a different sender\'s pending transactions', async () => {
      const senderA = new Uint8Array(32)
      senderA[0] = 1
      const txA0 = makeTx({ sender: 1, nonce: 0n })
      const txB0 = makeTx({ sender: 2, nonce: 0n })
      await pool.submit(txA0)
      await pool.submit(txB0)

      pool.pruneBelowNonce(senderA, 1n)

      expect(pool.has(txA0)).toBe(false)
      expect(pool.has(txB0)).toBe(true)
    })

    it('is a no-op for a sender with no pending transactions', () => {
      const sender = new Uint8Array(32)
      sender[0] = 99
      expect(pool.pruneBelowNonce(sender, 5n)).toBe(0)
    })

    it('removes nothing when the given nonce is not ahead of any pending transaction', async () => {
      const sender = new Uint8Array(32)
      sender[0] = 3
      const tx = makeTx({ sender: 3, nonce: 5n })
      await pool.submit(tx)

      expect(pool.pruneBelowNonce(sender, 5n)).toBe(0) // nonce 5 is not < 5
      expect(pool.has(tx)).toBe(true)
    })
  })

  describe('hasCapacityFor', () => {
    it('is true while there is room', async () => {
      const small = new Mempool({ verifier: validVerifier, maxSize: 2 })
      await small.submit(makeTx({ sender: 1, fee: 10n }))
      expect(small.hasCapacityFor(makeTx({ sender: 2, fee: 1n }))).toBe(true)
    })

    it('when full, is true only for a strictly higher fee than the lowest pending', async () => {
      const small = new Mempool({ verifier: validVerifier, maxSize: 2 })
      await small.submit(makeTx({ sender: 1, fee: 20n }))
      await small.submit(makeTx({ sender: 2, fee: 30n }))
      expect(small.hasCapacityFor(makeTx({ sender: 3, fee: 10n }))).toBe(false)
      expect(small.hasCapacityFor(makeTx({ sender: 3, fee: 20n }))).toBe(false)
      expect(small.hasCapacityFor(makeTx({ sender: 3, fee: 21n }))).toBe(true)
    })
  })
})
