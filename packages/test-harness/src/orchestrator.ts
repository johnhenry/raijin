/**
 * TestOrchestrator — manages a cluster of RaijinTestNodes with a shared
 * PartitionableNetwork and MockTimer for deterministic distributed testing.
 *
 * Two-phase setup: call addNode() for all nodes, then startAll() to construct
 * and start them. This ensures every node sees the same validator set.
 */

import { toHex } from '@johnhenry/raijin-core'
// NOTE: from the consensus SOURCE, not from '@johnhenry/raijin-consensus'.
// That specifier resolves to the package's built `dist`, which is only as
// fresh as the last build — and `ByzantinePeer` (consensus/test/helpers.ts)
// already builds its vote payloads against the source. Two ValidatorSet
// classes from two builds would silently disagree about `epoch()`, and a
// disagreement about the epoch is an invalid signature, not a failing
// assertion. One source, one epoch.
import { ValidatorSet } from '../../consensus/src/validator-set.js'
import {
  MockTimer,
  mockSign,
  mockVerifier,
  makeTestKey,
} from '../../consensus/test/helpers.js'
import { PartitionableNetwork } from './network/partitionable-network.js'
import { SeededPRNG } from './network/seeded-prng.js'
import type { CheckpointStore, GossipConfig } from '@johnhenry/raijin-validator'
import { RaijinTestNode } from './nodes/raijin-test-node.js'
import { ByzantineTestNode } from './nodes/byzantine-node.js'
import { EventCollector } from './timeline/event-collector.js'
import { ReportGenerator, type ReportEntry } from './timeline/report-generator.js'

/**
 * The chain id every node in an orchestrated cluster votes under.
 *
 * Matches the one `RaijinTestNode` gives its `ValidatorNode`; a Byzantine
 * node has to name the same chain as the nodes it lies to.
 */
const CHAIN_ID = 1n

export interface Checker {
  name: string
  check(nodes: Map<string, RaijinTestNode>): Promise<CheckResult>
}

export interface CheckResult {
  passed: boolean
  message: string
  details?: string
  /**
   * How many distinct heights a checker actually compared, when it makes
   * sense for that checker. A `passed: true` from zero comparisons means the
   * property held vacuously, not that it was verified -- see NoForkChecker.
   */
  heightsCompared?: number

}

export class TestOrchestrator {
  readonly network: PartitionableNetwork
  readonly timer: MockTimer
  /** Honest nodes only. Checkers run over these — a liar's view of the chain
   *  is not evidence of anything. */
  readonly nodes = new Map<string, RaijinTestNode>()
  /** Byzantine members of the validator set. See `addByzantineNode`. */
  readonly byzantine = new Map<string, ByzantineTestNode>()
  readonly events = new EventCollector()

  #validators: Uint8Array[] = []
  #nextIndex = 1
  #nodeKeys = new Map<string, Uint8Array>()
  #pendingNodes: string[] = []
  #pendingByzantine: string[] = []
  #built = false
  #nonces = new Map<string, bigint>()  // hex(from) → next nonce
  #seed: number | null = null
  /** Per-node view-change timeout override (see `addNode`'s `viewTimeout`
   *  option), applied both at `startAll()` and on any later restart. */
  #viewTimeouts = new Map<string, number>()
  #checkpoints = new Map<string, CheckpointStore>()
  #gossip: GossipConfig | undefined

  constructor(opts?: { seed?: number; gossip?: GossipConfig }) {
    this.#gossip = opts?.gossip
    this.network = new PartitionableNetwork()
    this.timer = new MockTimer()
    if (opts?.seed !== undefined) {
      this.#seed = opts.seed
      this.network.setPRNG(new SeededPRNG(opts.seed))
    }
  }

  /**
   * The seed this cluster was built with, or null if none was given.
   *
   * A seeded run is only reproducible if the seed is recoverable from a
   * failure, so tests that sweep seeds should print this one.
   */
  get seed(): number | null {
    return this.#seed
  }

  /**
   * Register a node ID. The actual RaijinTestNode is not constructed until
   * startAll() is called, so that every node sees the full validator set.
   *
   * `opts.viewTimeout` overrides this node's view-change timeout (see
   * `RaijinTestNodeConfig.viewTimeout`) — useful for tests that need to
   * exercise a view change without advancing the mock clock past the
   * default 10s. `opts.checkpoint` gives it durable memory (see
   * `ValidatorNodeConfig.checkpoint`); `restartNode` and `restartNodeViaSync`
   * do not use it, they bring back a node that has lost its disk.
   */
  addNode(id: string, opts?: { viewTimeout?: number; checkpoint?: CheckpointStore }): void {
    if (this.#built) throw new Error('Cannot add nodes after startAll()')
    const index = this.#nextIndex++
    const key = makeTestKey(index)
    this.#validators.push(key)
    this.#nodeKeys.set(id, key)
    this.#pendingNodes.push(id)
    if (opts?.viewTimeout !== undefined) this.#viewTimeouts.set(id, opts.viewTimeout)
    if (opts?.checkpoint) this.#checkpoints.set(id, opts.checkpoint)
    this.events.record(id, 'lifecycle', 'node-registered', { index })
  }

  /**
   * Register a validator that will LIE rather than crash.
   *
   * It joins the validator set exactly like an honest node — so it counts
   * toward `n`, it takes its turn as leader, and honest peers accept its
   * signatures — but no `ValidatorNode` is built for it. It is a transport
   * and a key (see `ByzantineTestNode`), which is the only way to get
   * behaviour an honest implementation would refuse to produce.
   *
   * Leader rotation is round-robin over registration order, so registering
   * the liar first makes it the leader for view 0.
   */
  addByzantineNode(id: string): void {
    if (this.#built) throw new Error('Cannot add nodes after startAll()')
    const index = this.#nextIndex++
    const key = makeTestKey(index)
    this.#validators.push(key)
    this.#nodeKeys.set(id, key)
    this.#pendingByzantine.push(id)
    this.events.record(id, 'lifecycle', 'byzantine-node-registered', { index })
  }

  /**
   * Build and start all registered nodes. Each node receives the complete
   * validator set so consensus quorum calculations are consistent.
   */
  startAll(): void {
    if (!this.#built) {
      const validatorsCopy = [...this.#validators]
      for (const id of this.#pendingNodes) {
        const key = this.#nodeKeys.get(id)!
        const node = new RaijinTestNode({
          id,
          publicKey: key,
          sign: mockSign(key),
          verify: mockVerifier,
          transport: this.network.createTransport(key),
          timer: this.timer,
          validators: validatorsCopy,
          checkpoint: this.#checkpoints.get(id),
          blockTime: 2000,
          viewTimeout: this.#viewTimeouts.get(id),
          gossip: this.#gossip,
        })
        this.nodes.set(id, node)
        this.events.record(id, 'lifecycle', 'node-added', {})
      }
      this.#pendingNodes = []

      for (const id of this.#pendingByzantine) {
        const key = this.#nodeKeys.get(id)!
        const node = new ByzantineTestNode({
          id,
          publicKey: key,
          chainId: CHAIN_ID,
          // Same members, same order as every honest node's set, so the
          // epoch inside its vote signatures matches theirs.
          validators: new ValidatorSet([...this.#validators]),
          transport: this.network.createTransport(key),
          spoof: (identity) => this.network.createTransport(identity),
        })
        this.byzantine.set(id, node)
        this.events.record(id, 'fault', 'byzantine-node-added', {})
      }
      this.#pendingByzantine = []

      this.#built = true
    }

    for (const [id, node] of this.nodes) {
      if (!node.running) {
        node.start()
        this.events.record(id, 'lifecycle', 'node-started', {})
      }
    }
  }

  /** Fund an account on ALL nodes (for consistent initial state). */
  async fundAccount(account: Uint8Array, amount: bigint): Promise<void> {
    for (const [, node] of this.nodes) {
      await node.fund(account, amount)
    }
  }

  /** Fund a node's own key on all nodes. */
  async fundNode(nodeId: string, amount: bigint): Promise<void> {
    await this.fundAccount(this.getKey(nodeId), amount)
  }

  /** Get the public key for a node. */
  getKey(nodeId: string): Uint8Array {
    const key = this.#nodeKeys.get(nodeId)
    if (!key) throw new Error(`Unknown node: ${nodeId}`)
    return key
  }

  /** Crash a node: stop it and disconnect from the network. */
  crashNode(id: string): void {
    const node = this.nodes.get(id)
    if (!node) throw new Error(`Unknown node: ${id}`)
    node.crash()
    this.network.disconnect(node.publicKey)
    this.events.record(id, 'fault', 'node-crashed', {})
  }

  /**
   * Restart a crashed node with a fresh ValidatorNode, same key.
   *
   * Its state store is seeded from a currently-running peer before it
   * rejoins consensus. Without this, a restarted node would start applying
   * new blocks against an EMPTY state while every other node has already
   * applied all prior blocks — deterministic execution then guarantees it
   * computes a *different* state root than everyone else for the very next
   * block, which is exactly the kind of divergence NoForkChecker exists to
   * catch (and, prior to the stateRoot fix, could never actually detect,
   * since every block's state root was unconditionally zero). Real
   * validators need a real state-sync protocol before safely rejoining;
   * this peer-copy is the test harness's minimal stand-in for that.
   *
   * Also seeds the fresh `PBFTConsensus`'s own chain-tip bookkeeping (see
   * `seedFinalized`, raijin#47) from the peer's `latestBlock`. Since this
   * method copies the store directly rather than through the real sync
   * protocol, nothing else does that seeding for it — without it, the
   * restarted node's brand-new consensus engine would start at
   * `lastFinalized = 0` while its copied store already reflects a much
   * later height, and `#onCommitted`'s number/parent-hash guard would then
   * refuse the very next block this node is asked to apply as "not
   * lastFinalized + 1", even though the store it's building on is correct.
   */
  async restartNode(id: string): Promise<void> {
    const key = this.#nodeKeys.get(id)
    if (!key) throw new Error(`Unknown node: ${id}`)

    const transport = this.network.reconnect(key)
    const newNode = new RaijinTestNode({
      id,
      publicKey: key,
      sign: mockSign(key),
      verify: mockVerifier,
      transport,
      timer: this.timer,
      validators: [...this.#validators],
      blockTime: 2000,
      viewTimeout: this.#viewTimeouts.get(id),
          gossip: this.#gossip,
    })

    const peer = [...this.nodes.values()].find((n) => n.running)
    if (peer) {
      newNode.store.importData(peer.store.exportData())
      if (peer.latestBlock) {
        await newNode.node.consensus.seedFinalized(peer.latestBlock)
      }
    }

    this.nodes.set(id, newNode)
    newNode.start()
    this.events.record(id, 'lifecycle', 'node-restarted', {})
  }

  /**
   * Restart a crashed node and catch it up through the REAL sync/catch-up
   * API (`RaijinTestNode.syncFrom` → `ValidatorNode.syncFrom` →
   * `PBFTConsensus.importSyncState` + state-store `exportData`/
   * `importData`) rather than `restartNode`'s direct store-copy stand-in.
   *
   * Exercises exactly what a rejoining validator now has available: the
   * peer's latest finalized height + state, its current view together with
   * the VIEW-CHANGE quorum that justifies it, and any round already in
   * flight (so the rejoined node can participate in it rather than only
   * being able to join at the next one) — see the `ConsensusSyncState` docs
   * in @johnhenry/raijin-consensus.
   *
   * Requires a currently-running peer to sync from.
   */
  async restartNodeViaSync(id: string): Promise<void> {
    const key = this.#nodeKeys.get(id)
    if (!key) throw new Error(`Unknown node: ${id}`)

    const peer = [...this.nodes.values()].find((n) => n.running && n.id !== id)
    if (!peer) throw new Error(`restartNodeViaSync(${id}): no running peer to sync from`)

    const transport = this.network.reconnect(key)
    const newNode = new RaijinTestNode({
      id,
      publicKey: key,
      sign: mockSign(key),
      verify: mockVerifier,
      transport,
      timer: this.timer,
      validators: [...this.#validators],
      blockTime: 2000,
      viewTimeout: this.#viewTimeouts.get(id),
          gossip: this.#gossip,
    })

    this.nodes.set(id, newNode)
    // `importSyncState` replays messages through the live-message handlers,
    // which require the engine to be running (see its docs) — start it
    // before syncing, the same order a real rejoining node would use.
    newNode.start()
    await newNode.syncFrom(peer)
    this.events.record(id, 'lifecycle', 'node-restarted-via-sync', {})
  }

  /** Drain all pending messages in the network. */
  async drainAll(): Promise<number> {
    const count = await this.network.drainAll()
    return count
  }

  /**
   * Drain the network fully, yielding between passes to let fire-and-forget
   * async chains (PBFT signing, hashing, applyBlock) complete and enqueue
   * their outbound messages. Uses macrotask yields, not wall-clock delays.
   *
   * Some of these chains are triggered directly by a timer firing (e.g.
   * PBFTConsensus#requestViewChange, spawned fire-and-forget from the view
   * timer callback) rather than by delivering a queued message — so on the
   * very first pass, right after the timer fires, the queue can still be
   * completely empty even though a broadcast is imminent once the pending
   * `hash()`/`sign()` promises resolve. A single empty double-check isn't
   * enough evidence that nothing is coming, so we require several
   * consecutive idle passes (not just one) before concluding the network
   * has actually quiesced.
   */
  async drainFully(maxPasses = 30, idleStreakToStop = 4): Promise<number> {
    let total = 0
    let idleStreak = 0
    for (let i = 0; i < maxPasses; i++) {
      const n = await this.drainAll()
      total += n
      // Yield to event loop — crypto.subtle operations (hashing, signing)
      // are real async I/O, not microtasks. setTimeout(0) lets them complete.
      await new Promise(r => setTimeout(r, 0))
      const n2 = await this.drainAll()
      total += n2

      if (n === 0 && n2 === 0) {
        idleStreak++
        if (idleStreak >= idleStreakToStop) break
      } else {
        idleStreak = 0
      }
    }
    return total
  }

  /** Partition: block messages between two groups (reversible). */
  partition(groupA: string[], groupB: string[]): void {
    const keysA = groupA.map(id => this.getKey(id))
    const keysB = groupB.map(id => this.getKey(id))
    this.network.partition(keysA, keysB)
    this.events.record('network', 'fault', 'partition', { groupA, groupB })
  }

  /** Heal all partitions (messages flow again). */
  healPartition(): void {
    this.network.healPartition()
    this.events.record('network', 'fault', 'partition-healed', {})
  }

  /** Advance the mock timer and drain messages. */
  async advanceTime(ms: number): Promise<void> {
    this.timer.advance(ms)
    this.network.advanceTime(ms)
    await this.drainFully()
  }

  /** Find the current leader node ID. */
  findLeader(): string | null {
    for (const [id, node] of this.nodes) {
      if (node.running && node.node.consensus.isLeader) {
        return id
      }
    }
    return null
  }

  /** Get the next nonce for an account (tracks across the orchestrator). */
  nextNonce(account: Uint8Array): bigint {
    const hex = toHex(account)
    const nonce = this.#nonces.get(hex) ?? 0n
    this.#nonces.set(hex, nonce + 1n)
    return nonce
  }

  /** Reset nonce tracking (e.g., after state reset). */
  resetNonces(): void {
    this.#nonces.clear()
  }

  /**
   * Convenience: find leader, submit a tx, propose block, drain.
   * Returns null if no leader or proposal fails.
   */
  async produceBlock(from?: Uint8Array, to?: Uint8Array, amount = 1n): Promise<boolean> {
    const leaderId = this.findLeader()
    if (!leaderId) return false
    const leader = this.nodes.get(leaderId)!

    const senderKey = from ?? this.#validators[0]
    const receiverKey = to ?? this.#validators[1 % this.#validators.length]
    const nonce = this.nextNonce(senderKey)

    await leader.submitTx(senderKey, receiverKey, amount, nonce)
    const block = await leader.proposeBlock()
    if (!block) return false
    await this.drainFully()
    return true
  }

  /** Run a checker against the current cluster state. */
  async check(checker: Checker): Promise<CheckResult> {
    const result = await checker.check(this.nodes)
    this.events.record('checker', 'check', checker.name, {
      passed: result.passed,
      message: result.message,
    })
    return result
  }

  /** Get running nodes only. */
  runningNodes(): Map<string, RaijinTestNode> {
    const running = new Map<string, RaijinTestNode>()
    for (const [id, node] of this.nodes) {
      if (node.running) running.set(id, node)
    }
    return running
  }

  /** Build a timeline of all recorded events. */
  buildTimeline(): ReturnType<EventCollector['getEvents']> {
    return this.events.getEvents()
  }

  /** Generate a summary report from check results. */
  generateReport(results: ReportEntry[]): string {
    return ReportGenerator.generate(results)
  }

  /** Get all validator keys. */
  get validatorKeys(): Uint8Array[] {
    return [...this.#validators]
  }
}
