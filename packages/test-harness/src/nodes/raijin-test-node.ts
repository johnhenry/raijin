/**
 * RaijinTestNode — wraps a real ValidatorNode for deterministic testing.
 */

import {
  InMemoryStateStore,
  TransactionType,
  accountKey,
  encodeAccount,
  encodeTx,
  toHex,
  type Transaction,
  type StateStore,
  type Block,
  type GenesisConfig,
} from '@johnhenry/raijin-core'
import type { ConsensusTimer, NetworkTransport } from '@johnhenry/raijin-consensus'
import { ValidatorNode, type GossipConfig, type CheckpointStore } from '@johnhenry/raijin-validator'
import { mockSign } from '../../../consensus/test/helpers.js'


export interface RaijinTestNodeConfig {
  /** Unique string ID for this node (for orchestrator bookkeeping). */
  id: string
  /** 32-byte public key for this validator. */
  publicKey: Uint8Array
  /** Sign function (from mockSign). */
  sign: (message: Uint8Array) => Promise<Uint8Array>
  /** Signature verifier (from mockVerifier). */
  verify: { verify(publicKey: Uint8Array, signature: Uint8Array, message: Uint8Array): Promise<boolean> }
  /** Network transport (from DeterministicNetwork.createTransport). */
  transport: NetworkTransport
  /** Shared MockTimer. */
  timer: ConsensusTimer
  /** All validator public keys. */
  validators: Uint8Array[]
  /** Block time in ms. Default: 2000. */
  blockTime?: number
  /** View-change timeout in ms (see `ValidatorNodeConfig.viewTimeout`).
   *  Default: PBFTConsensus's own default (10000). Mainly useful for tests
   *  that need to exercise a view change without waiting out a real 10s
   *  timeout on the mock clock. */
  viewTimeout?: number
  /** Transaction gossip config (default: enabled). */
  gossip?: GossipConfig
  /** First-class genesis (see `ValidatorNodeConfig.genesis`). */
  genesis?: GenesisConfig
  /** Expected genesis hash (see `ValidatorNodeConfig.genesisHash`). */
  genesisHash?: Uint8Array
  /** Chain id (default 1n). */
  chainId?: bigint
  /** State store (default: a fresh `InMemoryStateStore`). */
  store?: StateStore
  /** Durable chain-tip record (see `ValidatorNodeConfig.checkpoint`). */
  checkpoint?: CheckpointStore
  /** See `ValidatorNodeConfig.unsafeDiscardVotesAtHeight`. */
  unsafeDiscardVotesAtHeight?: bigint
}

export class RaijinTestNode {
  readonly id: string
  readonly publicKey: Uint8Array
  readonly store: StateStore
  readonly node: ValidatorNode

  #running = false
  #finalizedBlocks: Block[] = []

  constructor(config: RaijinTestNodeConfig) {
    this.id = config.id
    this.publicKey = config.publicKey
    this.store = config.store ?? new InMemoryStateStore()

    // `validators` is omitted when a genesis (which carries them) is given,
    // except to replace those of a halted chain.
    const { unsafeDiscardVotesAtHeight } = config
    const fromGenesis = config.genesis && unsafeDiscardVotesAtHeight === undefined
    this.node = new ValidatorNode({
      chainId: config.chainId ?? 1n,
      identity: {
        publicKey: config.publicKey,
        sign: config.sign,
        verify: config.verify,
      },
      transport: config.transport,
      timer: config.timer,
      store: this.store,
      validators: fromGenesis ? undefined : config.validators,
      blockTime: config.blockTime ?? 2000,
      viewTimeout: config.viewTimeout,
      gossip: config.gossip,
      genesis: config.genesis,
      genesisHash: config.genesisHash,
      checkpoint: config.checkpoint,
      unsafeDiscardVotesAtHeight,
    })

    this.node.onBlockFinalized((block) => {
      this.#finalizedBlocks.push(block)
    })
  }

  /** Start the validator node. */
  start(): void {
    if (this.#running) return
    this.#running = true
    this.node.start()
  }

  /** Stop the validator node gracefully. */
  stop(): void {
    if (!this.#running) return
    this.#running = false
    this.node.stop()
  }

  /** Crash the node (stop + disconnect handled externally). */
  crash(): void {
    this.stop()
  }

  /** Whether the node is running. */
  get running(): boolean {
    return this.#running
  }

  /** All blocks finalized by this node. */
  get finalizedBlocks(): Block[] {
    return this.#finalizedBlocks
  }

  /** The latest finalized block, or null. */
  get latestBlock(): Block | null {
    return this.node.latestBlock
  }

  /**
   * Fund an account by writing directly to the InMemoryStateStore.
   * This bypasses the state machine — use for test setup only.
   */
  async fund(account: Uint8Array, amount: bigint): Promise<void> {
    // Read existing account to preserve nonce/reputation, then add to balance
    const existing = await this.node.stateMachine.getAccount(account)
    await this.store.put(accountKey(account), encodeAccount({
      balance: existing.balance + amount,
      nonce: existing.nonce,
      reputation: existing.reputation,
    }))
  }

  /**
   * Submit a transfer transaction to this node's mempool.
   *
   * Signs with the test harness's HMAC-based `mockSign` scheme (see
   * consensus/test/helpers.ts), keyed by `from` — this is what
   * `mockVerifier` (wired as every node's tx-signature verifier) actually
   * checks. A garbage/unsigned placeholder would now be correctly rejected
   * by the mempool/state machine, since `mockVerifier` performs a real
   * check rather than trivially returning true.
   */
  async submitTx(from: Uint8Array, to: Uint8Array, amount: bigint, nonce = 0n): Promise<string> {
    const tx: Transaction = {
      from,
      to,
      value: amount,
      nonce,
      data: new Uint8Array([TransactionType.Transfer]),
      signature: new Uint8Array(0),
      chainId: 1n,
    }
    tx.signature = await mockSign(from)(encodeTx(tx))
    return this.node.submitTransaction(tx)
  }

  /**
   * Propose a block (only works if this node is the current leader).
   */
  async proposeBlock(): Promise<Block | null> {
    return this.node.blockProducer.produceBlock()
  }

  /**
   * Catch this (presumably just-restarted) node up on a running peer's
   * application state AND consensus view/round state, via the real
   * `ValidatorNode.syncFrom` protocol (state store `exportData`/
   * `importData`, plus the verified view/round catch-up — see
   * `PBFTConsensus.importSyncState`). Unlike `TestOrchestrator.restartNode`
   * (which seeds a fresh node's store directly as a stand-in), this
   * exercises the actual sync API a rejoining validator would use.
   */
  async syncFrom(peer: RaijinTestNode): Promise<void> {
    await this.node.syncFrom(peer.node)
  }

  /**
   * Take a snapshot of this node's state for comparison.
   */
  async snapshot(): Promise<{ latestBlock: Block | null; finalizedCount: number; stateRoot: Uint8Array }> {
    const stateRoot = await this.store.root()
    return {
      latestBlock: this.node.latestBlock,
      finalizedCount: this.#finalizedBlocks.length,
      stateRoot,
    }
  }
}
