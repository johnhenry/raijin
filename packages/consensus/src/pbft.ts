/**
 * PBFT consensus engine for Raijin.
 *
 * Implements a simplified Practical Byzantine Fault Tolerance protocol:
 * 1. Leader proposes a block (PRE-PREPARE)
 * 2. Validators acknowledge (PREPARE)
 * 3. Validators commit (COMMIT)
 * 4. Block is finalized when a quorum of `n - f` commits is collected
 *
 * View changes handle leader failure: if the leader doesn't propose
 * within the timeout, validators request a view change to rotate
 * to the next leader.
 *
 * What keeps two views from finalizing different blocks at one height
 * (raijin#68):
 * - A validator that asks to leave a view stops voting in it, so its
 *   VIEW-CHANGE is its last word on what it prepared there.
 * - The same goes for every view before the one it asks for, which may be more
 *   than one ahead (see `#viewToJoin`).
 * - That VIEW-CHANGE carries its latest prepared certificate. Any quorum of
 *   them overlaps any COMMIT quorum in an honest validator, so a block that may
 *   have been finalized is always named; the new leader must re-propose it and
 *   followers refuse anything else (see `permits`).
 *
 * Both rest on two things staying true for as long as a height is undecided
 * (raijin#69):
 * - A validator remembers its votes, across restarts too (see `voteStore`).
 * - The validator set stays the same: a change waits for the next final block
 *   (see `#adoptValidators`).
 */

import type { Block, StateMachine, TransactionReceipt, SignatureVerifier } from '@johnhenry/raijin-core'
import { hash, merkleRoot, encodeReceipt, encodeBlockHeader, encodeTxSigned, equal, toHex, blockHash, encodeMessage, decodeMessage } from '@johnhenry/raijin-core'
import { ValidatorSet } from './validator-set.js'
import { voteDigest, preparedDigest, type VotePhase } from './vote.js'
import type {
  NetworkTransport,
  ConsensusTimer,
  TimerHandle,
  ConsensusMessage,
  PrePrepareMessage,
  PrepareMessage,
  CommitMessage,
  ViewChangeMessage,
  NewViewMessage,
  PreparedCertificate,
  ConsensusSyncState,
  VoteStore,
} from './types.js'
import { PBFTPhase } from './types.js'

/**
 * How many sequences beyond the one we're currently on a PREPARE/COMMIT may
 * be buffered for (see `#handlePrepare`/`#handleCommit`'s buffering of
 * out-of-order messages, and `#replayBuffered`).
 *
 * This PBFT variant runs one round at a time — `propose()` throws
 * "Already in consensus round" if called before the previous one finalizes,
 * i.e. no pipelining — so a correct peer never legitimately votes more than
 * one sequence ahead of us. Bounding the lookahead at 1 keeps a Byzantine
 * validator from parking unboundedly many (view, sequence) buckets in
 * memory by signing votes for arbitrary far-future sequences; anything
 * further out is simply not buffered.
 */
const MAX_SEQUENCE_LOOKAHEAD = 1n

/**
 * How many sequences one sender may have votes buffered for. Only reachable
 * before a view's first proposal arrives, when there is no sequence to measure
 * `MAX_SEQUENCE_LOOKAHEAD` from: the round being opened, and the next one.
 */
const MAX_BUFFERED_SEQUENCES = 2

/**
 * Cap, in ms, for the exponential backoff between VIEW-CHANGE retries (see
 * `#armViewChangeRetry` / raijin#48). Unbounded backoff would eventually
 * make "the partition healed five minutes ago" indistinguishable from "this
 * node gave up"; capping it keeps the node retrying at a bounded worst-case
 * cadence for as long as it takes a NEW-VIEW to actually land.
 */
const MAX_VIEW_CHANGE_BACKOFF_MS = 60_000

export interface PBFTConfig {
  /** This node's public key. */
  identity: Uint8Array
  /**
   * Chain identifier — which deployment this node's votes are about.
   *
   * Required, with no default, for the same reason `chainId` is required on
   * a transaction: a default is an id that every deployment which never
   * chose one shares, and votes would then replay verbatim between them.
   * Every vote signature covers it (see `voteDigest`).
   */
  chainId: bigint
  /**
   * The validator set. It may be changed with `add`/`remove` at any time, but
   * once started the engine goes on using the set it has until its next block
   * is final. Every node has to make the same change at the same height, for
   * example in an `onBlockFinalized` handler.
   */
  validators: ValidatorSet
  /** Network transport for sending/receiving messages. */
  transport: NetworkTransport
  /** Timer for timeouts (injectable for testing). */
  timer: ConsensusTimer
  /** The state machine to apply blocks to. */
  stateMachine: StateMachine
  /** Block production interval in ms. Default: 2000. */
  blockTime?: number
  /** View change timeout in ms. Default: 10000. */
  viewTimeout?: number
  /** Sign a message. */
  sign: (message: Uint8Array) => Promise<Uint8Array>
  /**
   * Verify a signature against a message and the claimed signer's public
   * key. Used to authenticate PRE-PREPARE, PREPARE, COMMIT, and VIEW-CHANGE
   * votes before they're acted on — without this, any peer that can reach
   * `#handleMessage` could forge votes on behalf of any validator.
   *
   * Every vote is signed over a domain-separated payload (see `voteDigest`)
   * that names the chain, the validator-set epoch, the phase, the view and
   * the sequence, so no signature is reusable in another phase, another
   * round, another chain, or across a membership change.
   */
  verify: SignatureVerifier
  /**
   * Durable memory of this node's votes. With it, call `restore()` before
   * `start()`. Without it, a restarted validator can contradict its own votes,
   * and has to be counted among the `f` faulty ones (raijin#69).
   */
  voteStore?: VoteStore
  /**
   * **UNSAFE: can fork the chain.** For a chain that has halted because more
   * than `f` validators are gone for good (raijin#78). Read "Recovering a halted
   * chain" in the README before using it.
   *
   * The number of the block that cannot be decided, which is the last final one
   * plus 1. If `restore()` finds this node at that height with votes recorded
   * under another validator set, it ignores them and `validators` applies at
   * once. If another node has finalized a block there, this one may now finalize
   * a different one.
   *
   * It does nothing at any other height, nor for votes already recorded under
   * `validators`, so a restart does not discard the new votes as well. See
   * `votesDiscarded`.
   */
  unsafeDiscardVotesAtHeight?: bigint
}

/** What a `voteStore` record holds. */
interface VoteRecord {
  view: bigint
  viewChangeTarget: bigint
  viewJustification: ViewChangeMessage[]
  sequence: bigint
  vote: Vote | null
  prepared: PreparedCertificate | null
  /** Last finalized block number, and the set in use for the one after it. */
  finalized: bigint
  validators: Uint8Array[]
}

/** The block this node proposed or PREPAREd last. */
interface Vote {
  view: bigint
  number: bigint
  digest: Uint8Array
}

function sameKeys(a: Uint8Array[], b: Uint8Array[]): boolean {
  return a.length === b.length && a.every((key, i) => equal(key, b[i]))
}

/** The certificate for block `number` prepared in the highest view, if any. */
function latestPrepared(viewChanges: ViewChangeMessage[], number: bigint): PreparedCertificate | null {
  let latest: PreparedCertificate | null = null
  for (const { prepared } of viewChanges) {
    if (prepared?.block.header.number !== number) continue
    if (!latest || prepared.view > latest.view) latest = prepared
  }
  return latest
}

/**
 * Whether the leader of a view entered on `viewChanges` (a verified quorum)
 * may propose the block with this number and digest.
 *
 * If anyone prepared a block at that height, only the one from the highest
 * view: an earlier one cannot have been finalized, or the later view would
 * have had to re-propose it. If the only certificates are for LATER heights,
 * this height is already decided and nothing new belongs there.
 */
function permits(viewChanges: ViewChangeMessage[], number: bigint, digest: Uint8Array): boolean {
  const required = latestPrepared(viewChanges, number)
  if (required) return equal(required.digest, digest)
  return !viewChanges.some(({ prepared }) => prepared && prepared.block.header.number > number)
}

/**
 * A block whose header can be completed after execution (see `#finishCommit`)
 * without changing the original, which must keep hashing to its digest.
 */
function copyBlock(block: Block): Block {
  return { ...block, header: { ...block.header } }
}

/**
 * Whether `block`'s transactions are the ones its `txRoot` commits to. The
 * consensus digest covers only the header, so without this a prepared header
 * could be passed on with a different body.
 */
async function hasValidBody(block: Block): Promise<boolean> {
  try {
    const leaves = await Promise.all(block.transactions.map(async (tx) => hash(encodeTxSigned(tx))))
    return equal(await merkleRoot(leaves), block.header.txRoot)
  } catch {
    return false // malformed transaction
  }
}

export class PBFTConsensus {
  #identity: Uint8Array
  #identityHex: string
  #chainId: bigint
  /** The set in use. A copy: `#configuredValidators` may change mid-round. */
  #validators: ValidatorSet
  #configuredValidators: ValidatorSet
  /** Whether `#validators` has to stay as it is until the next final block:
   *  from `start()` on, or from the vote record this node came back with. */
  #validatorsFixed = false
  #transport: NetworkTransport
  #timer: ConsensusTimer
  #stateMachine: StateMachine
  #sign: (message: Uint8Array) => Promise<Uint8Array>
  #verify: SignatureVerifier
  #blockTime: number
  #viewTimeout: number
  #voteStore: VoteStore | null
  #restored = false
  #discardVotesAt: bigint | null
  #votesDiscarded = false
  /** The last write to `#voteStore`; they go one at a time, in order. */
  #saving: Promise<unknown> = Promise.resolve()

  // ── State ──
  #view = 0n
  #sequence = 0n
  #phase = PBFTPhase.Idle
  #running = false
  /**
   * The highest view this node has asked to move to; it never goes down. While
   * it is above `#view` the node has left `#view`, or only passes through it: it
   * takes no part in it, because a block it prepared now would be missing from
   * the VIEW-CHANGE it already sent (raijin#68).
   */
  #viewChangeTarget = 0n
  /** At most one block per view and height may get this node's vote. */
  #vote: Vote | null = null
  /**
   * Whether this view's first proposal has been seen (or made). Until then the
   * node cannot tell which sequence the leader will use, and a leader still
   * owes its followers the quorum it entered on. View 0 needs neither.
   */
  #viewOpened = true

  // ── Message collection ──
  // sequence:digest_hex → validator_hex → the actual signed message. Keeping the
  // message (not just a marker that its sender voted) is what lets
  // `exportSyncState` hand a rejoining peer real, independently-verifiable
  // votes instead of an assertion that a quorum happened.
  #prepares = new Map<string, Map<string, PrepareMessage>>()
  #commits = new Map<string, Map<string, CommitMessage>>()
  #viewChanges = new Map<string, Map<string, ViewChangeMessage>>() // newView → (validator_hex → message), only the highest view per sender
  /**
   * The VIEW-CHANGE quorum that justified the *current* view (empty for
   * view 0, which needs no justification). `#doViewChange` clears
   * `#viewChanges` once a view change completes — this is the durable copy
   * that `exportSyncState` hands to a rejoining/behind peer so it can verify
   * *why* this is the current view instead of taking our word for it (see
   * `importSyncState`).
   */
  #viewJustification: ViewChangeMessage[] = []
  #pendingBlock: Block | null = null
  #pendingDigest: Uint8Array | null = null
  /**
   * The accepted PRE-PREPARE for the round in flight (view, `#sequence`),
   * or null when idle between rounds. Unlike `#pendingBlock`/`#pendingDigest`
   * (which exist for local execution), this retains the actual *signed*
   * message so `exportSyncState` can hand it to a rejoining peer, which
   * verifies it exactly as if it had arrived over the wire (see
   * `importSyncState`).
   */
  #pendingPrePrepare: PrePrepareMessage | null = null
  /**
   * PREPARE/COMMIT messages that arrived for a sequence ahead of
   * `#sequence` — i.e. before this node had seen (or processed) the
   * PRE-PREPARE that makes them meaningful. A transport that doesn't
   * guarantee cross-link ordering (a real network, or an unordered
   * in-memory pub/sub) can deliver a PREPARE before the PRE-PREPARE it
   * depends on even though both were sent in the "right" order, and the
   * naive response — drop it — throws away one of the votes the node needs
   * to reach quorum, stalling the round into an unnecessary view change.
   * Buffered here, keyed by "view:sequence", and replayed by
   * `#replayBuffered` once the matching PRE-PREPARE lands. Bounded by
   * `MAX_SEQUENCE_LOOKAHEAD`; cleared on view change along with everything
   * else scoped to the old view.
   */
  #pendingPrepares = new Map<string, Map<string, PrepareMessage>>()
  #pendingCommits = new Map<string, Map<string, CommitMessage>>()
  /**
   * A PRE-PREPARE for `#sequence + 1` that arrived before this node finished
   * the round currently in flight for `#sequence` (see raijin#47).
   *
   * Before this buffer existed, `#handlePrePrepare` accepted a PRE-PREPARE
   * for the next sequence unconditionally as soon as it verified (leader,
   * view, digest, signature) — with no check that THIS round had actually
   * finished. A transport that doesn't guarantee cross-link ordering can
   * easily deliver the leader's next PRE-PREPARE (sent the moment the
   * leader itself finalizes) to a node that is still short a COMMIT or two
   * for the round in flight, because those specific commits are still stuck
   * on a slower link. Accepting it then would silently abandon the
   * in-flight round — including any PREPARE/COMMIT votes already collected
   * for it — and start executing the next block on top of state that never
   * saw the one it skipped, which is exactly the "silent divergence" #47
   * reports; `applyBlock`'s own number/parent-hash guard (`#onCommitted`) is
   * the second, independent line of defense against the same failure mode.
   *
   * Buffered here (mirroring `#pendingPrepares`/`#pendingCommits`), keyed by
   * "view:sequence", and replayed by `#onCommitted` once the round it was
   * waiting on actually finalizes. Bounded the same way PREPARE/COMMIT
   * lookahead is: only `#sequence + MAX_SEQUENCE_LOOKAHEAD` is ever
   * buffered, so a Byzantine leader can't park unboundedly many rounds'
   * worth of proposals in memory. At most one message per key — only the
   * real leader for a view can produce a validly-signed PRE-PREPARE for it,
   * so there is nothing to dedupe by sender the way prepares/commits are.
   */
  #pendingPrePrepares = new Map<string, PrePrepareMessage>()
  /**
   * The last block this node saw reach a PREPARE quorum, with that quorum.
   * Sent in every VIEW-CHANGE. Replaced only by a newer one: not cleared by a
   * view change, nor when the block is finalized -- this node may be the only
   * one left that can tell the next leader the block exists.
   */
  #prepared: PreparedCertificate | null = null
  /**
   * The number and canonical hash (see `blockHash`) of the last block this
   * node has actually applied to its state machine — this node's own view
   * of the chain tip, checked in `#onCommitted` immediately before
   * `applyBlock` (see raijin#47). Independent of `#sequence`, which tracks
   * the round currently or most recently in flight and is trusted nowhere
   * near execution: the point of this pair is to catch a block being
   * applied out of order or on the wrong parent even if `#sequence`
   * bookkeeping itself is (or becomes, through some other bug) wrong.
   * `0n` / all-zero for a node that hasn't finalized anything yet —
   * matches `BlockProducer`'s own genesis convention, so a first block
   * numbered `1` with an all-zero `parentHash` passes cleanly. Advanced by
   * `#onCommitted` after every block this node executes itself, and seeded
   * by `seedFinalized` for a node that instead adopted its state via
   * `ValidatorNode.importSyncState`.
   */
  #lastFinalizedNumber = 0n
  #lastFinalizedHash: Uint8Array = new Uint8Array(32)
  /** Consensus digest of that block (its hash BEFORE execution completed the
   *  header), or null if it was adopted rather than finalized here. */
  #lastFinalizedDigest: Uint8Array | null = null
  /**
   * The in-progress apply-and-finalize sequence for the block that just
   * reached a COMMIT quorum, if any (see `#onCommitted`/`#finishCommit`).
   * Exposed via `whenIdle` so `ValidatorNode.exportSyncState` can wait for
   * it before snapshotting the state store and reading `latestBlock`.
   *
   * Deliberately covers more than just the `StateMachine.applyBlock` call:
   * it spans everything from `applyBlock` (which mutates the store one
   * transaction at a time, not atomically — see `StateMachine.applyBlock`'s
   * own docs) through the `onBlockFinalized` notification that sets
   * `ValidatorNode#latestBlock`. An earlier version tracked only the
   * `applyBlock` call itself; that left a window, several `await`s wide,
   * between the store finishing its mutation and `latestBlock` actually
   * advancing to match, during which `exportSyncState` could observe a
   * store already reflecting block N+1 paired with a `latestBlock` that
   * still said N — 25/25 reproductions in raijin#51. Tracking the whole
   * sequence closes that window: nothing here is considered "idle" until
   * this node's own bookkeeping and every finalization listener have run.
   */
  #applyingBlock: Promise<void> | null = null

  // ── Timers ──
  #blockTimer: TimerHandle | null = null
  #viewTimer: TimerHandle | null = null
  /**
   * Backoff, in ms, for the NEXT view-change retry this node will send if
   * its own VIEW-CHANGE (from `#requestViewChange`) doesn't complete a view
   * change by itself — e.g. during a network partition, where nothing else
   * may ever nudge this node's view forward (see raijin#48). `null` means no
   * retry is pending: either the ordinary "wait for the leader" view timer
   * is what's currently armed, or this node isn't waiting on a view change
   * at all. Reset to `null` every time `#startViewTimer` runs, which is
   * every path that represents real progress (propose, an accepted
   * PRE-PREPARE, a finalized block, a completed view change) — so a fresh
   * stall always starts backing off from `#viewTimeout` again rather than
   * resuming wherever an earlier, unrelated stall left off.
   */
  #viewChangeBackoffMs: number | null = null

  // ── Callbacks ──
  #onBlockFinalized: ((block: Block, receipts: TransactionReceipt[]) => void)[] = []
  #onViewChange: ((newView: bigint) => void)[] = []

  constructor(config: PBFTConfig) {
    // Guard the JS callers the type system does not reach: an undefined
    // chainId would otherwise be signed as a chain id of its own, and every
    // node that forgot one would agree with every other node that forgot one.
    if (typeof config.chainId !== 'bigint') {
      throw new TypeError('PBFTConsensus: chainId is required and must be a bigint')
    }

    const discardVotesAt = config.unsafeDiscardVotesAtHeight ?? null
    // A number would never equal a height, and the option would do nothing.
    if (discardVotesAt !== null && typeof discardVotesAt !== 'bigint') {
      throw new TypeError('PBFTConsensus: unsafeDiscardVotesAtHeight must be a bigint')
    }

    this.#identity = config.identity
    this.#identityHex = toHex(config.identity)
    this.#chainId = config.chainId
    this.#configuredValidators = config.validators
    this.#validators = new ValidatorSet(config.validators.all())
    this.#voteStore = config.voteStore ?? null
    this.#discardVotesAt = discardVotesAt
    this.#transport = config.transport
    this.#timer = config.timer
    this.#stateMachine = config.stateMachine
    this.#sign = config.sign
    this.#verify = config.verify
    this.#blockTime = config.blockTime ?? 2000
    this.#viewTimeout = config.viewTimeout ?? 10000

    // Wire incoming messages
    this.#transport.onMessage((from, msg) => this.#handleMessage(from, msg))
  }

  // ── Public API ──────────────────────────────────────────────────────

  /**
   * Load what this node voted for before it stopped. Needed once, before
   * `start()`, if there is a `voteStore`. Call `seedFinalized` first if the
   * node resumes from a finalized block.
   */
  async restore(): Promise<void> {
    if (this.#restored || !this.#voteStore) return
    const bytes = await this.#voteStore.load()
    const record = bytes && decodeMessage<VoteRecord>(bytes)
    if (record && this.#mustDiscard(record)) {
      this.#votesDiscarded = true
    } else if (record) {
      this.#view = record.view
      this.#viewChangeTarget = record.viewChangeTarget
      this.#viewJustification = record.viewJustification
      this.#sequence = record.sequence
      this.#vote = record.vote
      this.#viewOpened = record.view === 0n || record.vote?.view === record.view
      // The height it was working on keeps the set it was started with, even if
      // the node comes back configured with another.
      if (record.finalized >= this.#lastFinalizedNumber) {
        this.#validators = new ValidatorSet(record.validators)
        this.#validatorsFixed = true
      }
      if (record.prepared && await this.#verifyCertificate(record.prepared, record.view + 1n)) {
        this.#prepared = record.prepared
      }
    }
    this.#restored = true
  }

  /** Whether `unsafeDiscardVotesAtHeight` is about this record. */
  #mustDiscard({ finalized, validators }: VoteRecord): boolean {
    return this.#discardVotesAt === this.#lastFinalizedNumber + 1n
      && finalized <= this.#lastFinalizedNumber // else that height is decided
      && !sameKeys(validators, this.#configuredValidators.all())
  }

  /** Start the consensus engine. */
  start(): void {
    if (this.#running) return
    if (this.#voteStore && !this.#restored) {
      throw new Error('PBFTConsensus: call restore() before start() when using a voteStore')
    }
    if (!this.#validatorsFixed) this.#adoptValidators()
    this.#validatorsFixed = true
    this.#running = true
    this.#startViewTimer()

    // If we're the leader for the current view, start block timer
    if (this.isLeader) {
      this.#startBlockTimer()
    }
  }

  /** Stop the consensus engine. */
  stop(): void {
    this.#running = false
    if (this.#blockTimer) this.#timer.clear(this.#blockTimer)
    if (this.#viewTimer) this.#timer.clear(this.#viewTimer)
    this.#blockTimer = null
    this.#viewTimer = null
  }

  /** Propose a block (called by the leader). */
  async propose(block: Block): Promise<void> {
    this.#assertCanPropose()
    const digest = await hash(this.#serializeBlockHeader(block))
    if (!(await hasValidBody(block))) throw new Error('Block txRoot does not match its transactions')
    this.#assertCanPropose() // the view may have moved on while hashing
    if (!this.#mayVoteFor(block.header.number, digest)) {
      throw new Error(`Already voted for another block ${block.header.number} in view ${this.#view}`)
    }

    this.#sequence++
    await this.#openRound(block, digest)
  }

  #assertCanPropose(): void {
    if (!this.isLeader) throw new Error('Only the leader can propose')
    if (this.#viewChangeTarget > this.#view) throw new Error('Cannot propose while leaving the view')
    if (this.#phase !== PBFTPhase.Idle) throw new Error('Already in consensus round')
  }

  /**
   * Start a round for `block` at the current (view, sequence): PRE-PREPARE it
   * and add this node's own PREPARE. Claims the round synchronously, before
   * anything else can propose.
   */
  async #openRound(block: Block, digest: Uint8Array): Promise<void> {
    const view = this.#view
    const sequence = this.#sequence
    const viewChanges = this.#viewOpened ? [] : [...this.#viewJustification]
    this.#viewOpened = true
    this.#pendingBlock = block
    this.#pendingDigest = digest
    this.#phase = PBFTPhase.PrePrepared
    this.#vote = { view, number: block.header.number, digest }
    if (!(await this.#remember())) return

    // Broadcast PRE-PREPARE, signed so that acceptance does not rest on the
    // transport's `from` alone.
    const signature = await this.#signVote('pre-prepare', view, sequence, digest)
    // The round may be over by now: a view change, or `seedFinalized`.
    if (!this.#votesIn(view) || this.#pendingBlock !== block) return
    const msg: PrePrepareMessage = {
      type: 'pre-prepare',
      view,
      sequence,
      block,
      digest,
      from: this.#identity,
      signature,
      viewChanges,
    }
    this.#pendingPrePrepare = msg
    this.#transport.broadcast(msg)

    // Leader also sends PREPARE so other peers can count it
    const prepare = await this.#signVote('prepare', view, sequence, digest)
    if (!(await this.#sendPrepare(view, sequence, digest, prepare))) return

    // Reset view timer (we're making progress)
    this.#resetViewTimer()
  }

  /** Broadcast and count this node's own PREPARE. False if the node has left
   *  the view meanwhile, in which case nothing was sent. */
  async #sendPrepare(view: bigint, sequence: bigint, digest: Uint8Array, signature: Uint8Array): Promise<boolean> {
    if (!this.#votesIn(view)) return false
    const prepare: PrepareMessage = { type: 'prepare', view, sequence, digest, from: this.#identity, signature }
    this.#transport.broadcast(prepare)
    await this.#addPrepare(prepare)
    return true
  }

  /** Register a callback for when a block is finalized. */
  onBlockFinalized(handler: (block: Block, receipts: TransactionReceipt[]) => void): void {
    this.#onBlockFinalized.push(handler)
  }

  /** Register a callback for view changes. */
  onViewChange(handler: (newView: bigint) => void): void {
    this.#onViewChange.push(handler)
  }

  /** Current view number. */
  get currentView(): bigint { return this.#view }

  /** Current sequence number. */
  get currentSequence(): bigint { return this.#sequence }

  /** Current consensus phase. */
  get phase(): PBFTPhase { return this.#phase }

  /** Whether this node is the current leader. */
  get isLeader(): boolean {
    const leader = this.#validators.leaderForView(this.#view)
    return equal(leader, this.#identity)
  }

  /** The current leader's public key. */
  get currentLeader(): Uint8Array {
    return this.#validators.leaderForView(this.#view)
  }

  /** Whether `restore()` ignored this node's recorded votes because of
   *  `unsafeDiscardVotesAtHeight`. */
  get votesDiscarded(): boolean { return this.#votesDiscarded }

  /** Whether the engine is running. */
  get running(): boolean { return this.#running }

  /**
   * Resolves once any apply-and-finalize sequence this node currently has in
   * flight (see `#onCommitted`/`#finishCommit`, and `#applyingBlock`'s own
   * docs) has fully settled. `exportSyncState`'s own docs call it "safe to
   * call at any time, including mid-round" — true for the view/round
   * bookkeeping it snapshots, but the underlying state STORE can still be
   * mid-mutation if a peer asks for a sync while this node is applying its
   * own pending block one transaction at a time (raijin#47), and even once
   * the store settles, `ValidatorNode#latestBlock` doesn't advance to match
   * until a few `await`s later (raijin#51) — this waits for both.
   * `ValidatorNode.exportSyncState` awaits this before calling the store's
   * `exportData()` and reading `latestBlock`, so a sync never hands out a
   * store and a `latestBlock` that disagree with each other.
   *
   * Never rejects, even if the in-flight sequence itself fails — a caller
   * waiting only to know "is the mutation over" doesn't need (and shouldn't
   * have to handle) an error that's already being surfaced to whatever
   * originally awaited it inside `#onCommitted`.
   */
  async whenIdle(): Promise<void> {
    if (this.#applyingBlock) {
      await this.#applyingBlock.catch(() => {})
    }
  }

  /**
   * Seed this node's notion of the chain tip (`#lastFinalizedNumber`/
   * `#lastFinalizedHash` — see their docs) from a block adopted out of
   * band, i.e. via `ValidatorNode.importSyncState`'s state-store import
   * rather than by this node executing the block itself through
   * `#onCommitted`.
   *
   * Without this, a freshly-synced node would start `#onCommitted`'s
   * defense-in-depth check from genesis even though its imported store
   * already reflects a much later height, and would then refuse the very
   * next — legitimately ordered — block as "not lastFinalized + 1" (see
   * raijin#47).
   *
   * Only ever moves the tip forward: an out-of-band call must not be able
   * to regress a node's own, already-more-current view of the chain,
   * e.g. if this is called with a stale snapshot after this node has
   * already finalized further on its own.
   *
   * A pending change to the validator set takes effect here as well, and a
   * round still deciding that height or an earlier one is dropped (raijin#76).
   */
  async seedFinalized(block: Block): Promise<void> {
    // Block 0 (genesis) is the one case where `number === lastFinalized`
    // still has to take effect: a fresh node starts at number 0 with an
    // all-zero hash, and seeding it with the real genesis hash is what makes
    // block 1's `parentHash` check line up.
    if (block.header.number < this.#lastFinalizedNumber) return
    if (block.header.number === this.#lastFinalizedNumber && block.header.number !== 0n) return
    this.#lastFinalizedNumber = block.header.number
    this.#lastFinalizedDigest = null
    if (this.#pendingBlock && this.#phase !== PBFTPhase.Committed
      && this.#pendingBlock.header.number <= block.header.number) {
      this.#phase = PBFTPhase.Idle
      this.#pendingBlock = null
      this.#pendingDigest = null
      this.#pendingPrePrepare = null
      this.#prepares.clear()
      this.#commits.clear()
    }
    this.#adoptValidators()
    this.#lastFinalizedHash = await blockHash(block)
  }

  /**
   * Snapshot enough of this node's view/round state for a rejoining or
   * behind peer to catch up (see `importSyncState` and the `ConsensusSyncState`
   * docs). Cheap and side-effect free — safe to call at any time, including
   * mid-round.
   */
  exportSyncState(): ConsensusSyncState {
    const roundKey = this.#pendingDigest ? this.#roundKey(this.#sequence, this.#pendingDigest) : null
    return {
      view: this.#view,
      viewChangeJustification: [...this.#viewJustification],
      prepared: this.#prepared,
      sequence: this.#sequence,
      prePrepare: this.#pendingPrePrepare,
      prepares: roundKey ? [...(this.#prepares.get(roundKey)?.values() ?? [])] : [],
      commits: roundKey ? [...(this.#commits.get(roundKey)?.values() ?? [])] : [],
    }
  }

  /**
   * Adopt a peer's view/round state (see `exportSyncState`) after this node
   * has fallen behind — e.g. it just restarted after a crash or a partition
   * healed. Call `start()` first: this method replays messages through the
   * same handlers a live peer's messages go through, and those handlers
   * require the engine to be running to register on time (view/block
   * timers, etc.).
   *
   * Everything here is re-verified, never trusted on the exporting peer's
   * say-so:
   *  - Adopting a *newer* view requires an actual quorum (`n - f`) of
   *    validly-signed, distinct-sender VIEW-CHANGE messages agreeing on
   *    that view (skipped only for view 0, which needs no justification) —
   *    exactly the check `#handleNewView` applies to an unsolicited
   *    NEW-VIEW, because that is what this is: a NEW-VIEW obtained out of
   *    band instead of over the wire.
   *  - The peer's prepared certificate is adopted only if its PREPARE quorum
   *    checks out and it is newer than this node's own; otherwise it is ignored.
   *  - The in-flight round (if any) is adopted by replaying its PRE-PREPARE
   *    and PREPARE/COMMIT votes through `#handlePrePrepare`/`#handlePrepare`/
   *    `#handleCommit` — the exact authenticated path a live message takes,
   *    signatures included. A vote that doesn't verify contributes nothing,
   *    same as it wouldn't from the wire.
   *
   * Does not touch application state — pair with the state store's own
   * `exportData`/`importData` (see `ValidatorNode.importSyncState`) so the
   * state root the node computes for the next block agrees with its peers.
   */
  async importSyncState(state: ConsensusSyncState): Promise<void> {
    if (state.view > this.#view) {
      const verified = await this.#verifyViewChangeQuorum(state.view, state.viewChangeJustification)
      if (!verified) {
        throw new Error(
          `importSyncState: view-change justification for view ${state.view} does not meet quorum`,
        )
      }
      // Seed `#viewChanges` with the verified quorum -- see
      // `#seedViewChangeQuorum`'s docs (shared with `#handleNewView`).
      this.#seedViewChangeQuorum(state.view, verified)
      // With a round already in flight, join that one (below) rather than
      // opening the view a second time if this node happens to lead it.
      await this.#doViewChange(state.view, state.prePrepare === null)
    }

    if (state.prepared && await this.#verifyCertificate(state.prepared, state.view + 1n)) {
      this.#recordPrepared(state.prepared)
    }

    // Catch the sequence counter up even when there's no in-flight round to
    // replay (idle far behind). If a round IS replayed below,
    // `#handlePrePrepare` overwrites this with the same value anyway --
    // and, since raijin#47, `#handlePrePrepare`'s own acceptance check for
    // the idle case is keyed off `#lastFinalizedNumber` rather than
    // `#sequence` (see its docs) specifically so this pre-bump can stay
    // this simple without fighting that check.
    if (state.sequence > this.#sequence) {
      this.#sequence = state.sequence
    }

    if (state.prePrepare && state.prePrepare.view === this.#view) {
      await this.#handlePrePrepare(state.prePrepare.from, state.prePrepare)
      for (const msg of state.prepares) {
        await this.#handlePrepare(msg.from, msg)
      }
      for (const msg of state.commits) {
        await this.#handleCommit(msg.from, msg)
      }
    }
  }

  // ── Message handlers ────────────────────────────────────────────────

  async #handleMessage(from: Uint8Array, msg: ConsensusMessage): Promise<void> {
    if (!this.#running) return
    if (!this.#validators.has(from)) return // Ignore non-validators
    // Signatures are checked against `from`, but votes are counted and passed
    // on under the message's own `from`. Were the two allowed to differ, one
    // validator could cast everybody's votes.
    if ('from' in msg && !equal(msg.from, from)) return

    switch (msg.type) {
      case 'pre-prepare': return this.#handlePrePrepare(from, msg)
      case 'prepare': return this.#handlePrepare(from, msg)
      case 'commit': return this.#handleCommit(from, msg)
      case 'view-change': return this.#handleViewChange(from, msg)
      case 'new-view': return this.#handleNewView(from, msg)
    }
  }

  async #handlePrePrepare(from: Uint8Array, msg: PrePrepareMessage): Promise<void> {
    // Only accept from the current leader
    const leader = this.#validators.leaderForView(msg.view)
    if (!equal(from, leader)) return

    // View must match, and we must still be taking part in it
    if (!this.#votesIn(msg.view)) return

    // Verify digest
    const blockBytes = this.#serializeBlockHeader(msg.block)
    const digest = await hash(blockBytes)
    if (!equal(digest, msg.digest)) return

    // Verify the leader actually signed this proposal. `from` comes from the
    // transport; the signature is what makes it mean something.
    if (!(await this.#verifyVote('pre-prepare', msg.view, msg.sequence, digest, msg.signature, from))) return
    if (!(await hasValidBody(msg.block))) return

    // Did the leader honour what was prepared in earlier views (raijin#68)?
    const permitted = await this.#isPermitted(msg, digest)

    // Everything from here to accepting the proposal is synchronous, so two
    // proposals verified concurrently cannot both be accepted.
    if (!this.#votesIn(msg.view)) return

    // Only gate on sequence while a round is genuinely IN FLIGHT for this
    // node (`#phase !== Idle`) — that is precisely the scenario raijin#47
    // describes: a PRE-PREPARE for the next sequence arriving before this
    // node finished the round it's currently on. Accepting it now would
    // abandon that round (and the votes already collected for it) and
    // start executing the next block on state that never saw the one it
    // skipped. Buffer it instead, the same way `#handlePrepare`/
    // `#handleCommit` buffer an early PREPARE/COMMIT, and replay it from
    // `#onCommitted` once the in-flight round actually finalizes.
    //
    // Deliberately NOT gated at all while idle. It's tempting to also
    // require `msg.sequence === #lastFinalizedNumber + 1` there, but
    // `#sequence` (what a same-sequence check would have to compare
    // against) is the last round this node ATTEMPTED, not the last one it
    // FINALIZED — a view change can abandon a round that reached Prepared
    // but never Committed (see `#doViewChange`), landing back on Idle at
    // the SAME `#sequence` it was already on. The new view is entitled to
    // re-propose exactly that sequence, and a leader whose own bookkeeping
    // legitimately moved past it after such an abandonment is not the bug
    // this check exists for. Block-level correctness for whatever finally
    // gets proposed is `#onCommitted`'s job (its number/parent-hash guard
    // checks the BLOCK's own header against `#lastFinalizedNumber`/
    // `#lastFinalizedHash`, independent of this counter) — that is the
    // actual, independent safety net; this check only prevents abandoning
    // a round already in progress.
    if (this.#phase !== PBFTPhase.Idle) {
      // Stale, or a second proposal for the round we're on: voting for that
      // too would let one view produce two prepared certificates.
      if (msg.sequence <= this.#sequence) return
      if (msg.sequence > this.#sequence + MAX_SEQUENCE_LOOKAHEAD) return // too far ahead, drop
      this.#pendingPrePrepares.set(this.#bufferKey(msg.view, msg.sequence), msg)
      return
    }

    // The new leader is re-proposing the block we finalized last, for peers
    // that did not see it finalize. They need our votes to catch up.
    if (!this.#viewOpened && this.#lastFinalizedDigest && equal(digest, this.#lastFinalizedDigest)) {
      await this.#revoteFinalized(msg)
      return
    }

    if (!permitted) return

    // Validate the proposed BLOCK's own number/parent against this node's
    // actual chain tip *now*, before PREPAREing it -- not only in
    // `#onCommitted` right before `applyBlock` (raijin#50). The apply-time
    // check alone lets a lagging/stale leader's proposal sail through
    // PRE-PREPARE/PREPARE/COMMIT (every node happily prepares and commits
    // it, since nothing before `#onCommitted` looked at the block's own
    // header) and only get refused at the very end, by every node,
    // simultaneously. That triggers a view change, but the next leader's
    // NEW-VIEW carries the very same (now-prepared) stale block forward
    // (see `#doViewChange`'s carry-over, and the guard added there), and
    // the same refusal repeats forever -- a permanent halt, reproduced 3/3
    // times in the issue. Checking here instead means a stale proposal is
    // rejected before a single PREPARE is sent for it, so it never reaches
    // a prepared certificate in the first place and there is nothing to
    // carry into the next view. A node that rejects here does not itself
    // resync -- it simply lets its view timer (untouched by a rejection)
    // run out and the normal view-change path rotate to the next leader,
    // the same as if the leader had never proposed at all.
    if (msg.block.header.number !== this.#lastFinalizedNumber + 1n) return
    if (!equal(msg.block.header.parentHash, this.#lastFinalizedHash)) return
    // We may have voted in this view before a restart.
    if (!this.#mayVoteFor(msg.block.header.number, digest)) return

    // Accept the proposal
    this.#pendingBlock = msg.block
    this.#pendingDigest = digest
    this.#pendingPrePrepare = msg
    this.#sequence = msg.sequence
    this.#phase = PBFTPhase.PrePrepared
    this.#viewOpened = true
    this.#vote = { view: msg.view, number: msg.block.header.number, digest }

    if (this.#isValidator()) {
      // Sign before saving: that can take long enough for the round to finish
      // without us, and the vote belongs to the set that is deciding it.
      const signature = await this.#signVote('prepare', msg.view, msg.sequence, digest)
      if (!(await this.#remember())) return
      if (!(await this.#sendPrepare(msg.view, msg.sequence, digest, signature))) return
    }

    // Now that we know (view, sequence), replay any PREPARE/COMMIT that
    // arrived for it before we did — see `#pendingPrepares`/`#pendingCommits`.
    await this.#replayBuffered(msg.view, msg.sequence)

    this.#resetViewTimer()
  }

  /**
   * Whether the leader may propose this block in this view (see `permits`).
   * Our own quorum usually settles it. If it does not, the leader may have
   * entered on a different one, so check the quorum it sent instead.
   */
  async #isPermitted(msg: PrePrepareMessage, digest: Uint8Array): Promise<boolean> {
    if (msg.view === 0n) return true
    const { number } = msg.block.header
    if (permits(this.#viewJustification, number, digest)) return true
    const verified = await this.#verifyViewChangeQuorum(msg.view, msg.viewChanges)
    return verified !== null && permits(verified, number, digest)
  }

  /**
   * PREPARE and COMMIT the block this node already finalized, in a view that
   * re-proposes it. Nothing is executed again. The view timer keeps running:
   * for this node it is not progress.
   */
  async #revoteFinalized({ view, sequence, digest, block }: PrePrepareMessage): Promise<void> {
    this.#sequence = sequence
    this.#viewOpened = true
    this.#takeBuffered(view, sequence)
    this.#vote = { view, number: block.header.number, digest }
    if (!this.#isValidator()) return
    if (!(await this.#remember())) return

    for (const type of ['prepare', 'commit'] as const) {
      const signature = await this.#signVote(type, view, sequence, digest)
      if (!this.#votesIn(view)) return
      this.#transport.broadcast({ type, view, sequence, digest, from: this.#identity, signature })
    }
  }

  async #handlePrepare(from: Uint8Array, msg: PrepareMessage): Promise<void> {
    if (!(await this.#admitVote('prepare', from, msg))) return

    if (this.#viewOpened && msg.sequence === this.#sequence) {
      await this.#addPrepare(msg)
      return
    }

    // We haven't seen this round's PRE-PREPARE yet (it may simply not have
    // arrived — see the class-level note on buffering). Hold the vote;
    // `#handlePrePrepare` replays it once the PRE-PREPARE for
    // (msg.view, msg.sequence) is accepted.
    this.#bufferVote(this.#pendingPrepares, from, msg)
  }

  async #handleCommit(from: Uint8Array, msg: CommitMessage): Promise<void> {
    if (!(await this.#admitVote('commit', from, msg))) return

    if (this.#viewOpened && msg.sequence === this.#sequence) {
      await this.#addCommit(msg)
      return
    }

    this.#bufferVote(this.#pendingCommits, from, msg)
  }

  /** Whether a vote is relevant to where this node is now, and genuine. */
  async #admitVote(phase: 'prepare' | 'commit', from: Uint8Array, msg: PrepareMessage | CommitMessage): Promise<boolean> {
    const relevant = () => {
      if (!this.#votesIn(msg.view)) return false
      // Before the view's first proposal any sequence could be the leader's.
      if (!this.#viewOpened) return true
      // A correct peer votes at most one sequence ahead of us under this
      // (unpipelined) protocol; anything further is not worth buffering.
      return msg.sequence >= this.#sequence && msg.sequence <= this.#sequence + MAX_SEQUENCE_LOOKAHEAD
    }
    return relevant()
      && await this.#verifyVote(phase, msg.view, msg.sequence, msg.digest, msg.signature, from)
      && relevant() // things may have moved while verifying
  }

  async #handleViewChange(from: Uint8Array, msg: ViewChangeMessage): Promise<void> {
    // A view change only ever moves forward. A VIEW-CHANGE signature covers
    // (newView, sequence) and nothing time-bound, so a recorded quorum stays
    // valid forever; without this check, replaying one rewinds `#view` and
    // clears every in-flight round, indefinitely, with no keys required.
    if (msg.newView <= this.#view) {
      // `from` is requesting (or, via `#armViewChangeRetry`'s backoff,
      // re-requesting) a view we've already reached or passed -- most
      // likely a partition straggler that missed the NEW-VIEW we broadcast
      // on completing our own view change (see `#doViewChange`, raijin#53),
      // or one that's fallen even further behind since. Silently dropping
      // this used to leave `from` with no way to learn we'd moved on except
      // by independently assembling its own quorum -- which a minority-side
      // straggler can never do alone. Reply with proof of our *actual*
      // current view instead: this lets `from` jump straight there in one
      // hop, however many views behind it is, rather than only being able
      // to catch up one view at a time via retries we keep ignoring.
      if (this.#view > 0n && this.#viewJustification.length > 0) {
        this.#transport.send(from, {
          type: 'new-view',
          view: this.#view,
          viewChanges: [...this.#viewJustification],
        })
      }
      return
    }

    if (!(await this.#verifyViewChange(msg))) return
    if (msg.newView <= this.#view) return // got there while verifying

    await this.#countViewChange(msg)
  }

  /**
   * Count a verified VIEW-CHANGE, entering the view once there is a quorum.
   * Short of that, `f + 1` requests for views above our own make us join them.
   */
  async #countViewChange(msg: ViewChangeMessage): Promise<void> {
    if (!this.#validators.has(msg.from)) return
    const key = msg.newView.toString()
    const sender = toHex(msg.from)
    // One message per sender, for the highest view it asked for: a validator
    // that asks for a view takes no part in any before it, and one that signs
    // requests for ever more views must not fill our memory with them.
    for (const [view, requests] of this.#viewChanges) {
      const held = requests.get(sender)
      if (!held) continue
      if (held.newView > msg.newView) return
      requests.delete(sender)
      if (requests.size === 0) this.#viewChanges.delete(view)
    }
    if (!this.#viewChanges.has(key)) {
      this.#viewChanges.set(key, new Map())
    }
    this.#viewChanges.get(key)!.set(sender, msg)

    const count = this.#viewChanges.get(key)!.size
    if (count >= this.#validators.quorumSize()) {
      await this.#doViewChange(msg.newView)
      return
    }

    const view = this.#viewToJoin()
    if (view !== null) await this.#requestViewChange(view)
  }

  /**
   * The view this node should ask for because others have, or null: PBFT's
   * liveness rule (Castro and Liskov, 4.5.2). Without it, validators that are
   * in different views each ask for the one after their own and no request ever
   * gets a quorum (raijin#74).
   *
   * Among `f + 1` validators at least one is honest, so the `f` faulty ones
   * cannot move anybody by themselves. For the same reason the smallest of the
   * views they ask for is at most one that an honest validator wants.
   */
  #viewToJoin(): bigint | null {
    if (!this.#running) return null
    // One request per sender (see `#countViewChange`).
    const wanted = [...this.#viewChanges.values()]
      .flatMap((requests) => [...requests.values()].map(({ newView }) => newView))
      .filter((newView) => newView > this.#view && newView > this.#viewChangeTarget)
    if (wanted.length <= this.#validators.maxFaults) return null
    return wanted.reduce((a, b) => (b < a ? b : a))
  }

  /**
   * Handle an incoming NEW-VIEW message. NEW-VIEW is not produced by this
   * implementation today (view changes complete directly once a quorum of
   * VIEW-CHANGE messages is observed — see #handleViewChange), but the
   * message type is part of the wire protocol and a malicious or buggy peer
   * could send one unsolicited. We must not act on it unless it's actually
   * backed by a real quorum (`n - f`) of validly-signed, distinct-sender
   * VIEW-CHANGE messages agreeing on the claimed view — otherwise a single
   * validator could force every other node to jump views at will.
   */
  async #handleNewView(_from: Uint8Array, msg: NewViewMessage): Promise<void> {
    // Forward only — see #handleViewChange. A NEW-VIEW is the cheapest replay:
    // one message carrying a recorded quorum.
    if (msg.view <= this.#view) return

    const verified = await this.#verifyViewChangeQuorum(msg.view, msg.viewChanges)
    if (!verified || msg.view <= this.#view) return

    // Seed `#viewChanges` with the verified quorum so `#doViewChange`
    // captures it into `#viewJustification` exactly as it would for a
    // quorum won live through `#handleViewChange` (raijin#53: without this,
    // a node that only ever catches up via NEW-VIEW never has a
    // justification of its own to hand onward -- to a straggler probing it
    // with a stale VIEW-CHANGE, or in a further re-broadcast/export -- even
    // though the quorum it just verified is exactly as real as one it
    // would have collected live).
    this.#seedViewChangeQuorum(msg.view, verified)
    await this.#doViewChange(msg.view)
  }

  /**
   * Seed `#viewChanges[view]` with an externally-supplied, already-verified
   * VIEW-CHANGE quorum so the upcoming `#doViewChange(view)` call captures
   * it into `#viewJustification` the same way it would a quorum won live
   * through `#handleViewChange`. Shared by `#handleNewView` and
   * `importSyncState` — both hand `#doViewChange` a quorum that arrived by
   * some means other than one-by-one gossip.
   */
  #seedViewChangeQuorum(view: bigint, viewChanges: ViewChangeMessage[]): void {
    const map = new Map<string, ViewChangeMessage>()
    for (const vc of viewChanges) map.set(toHex(vc.from), vc)
    this.#viewChanges.set(view.toString(), map)
  }

  /**
   * The valid, distinct-sender VIEW-CHANGE messages for `view` among
   * `viewChanges`, or null if they are fewer than a quorum (`n - f`). Shared by
   * `#handleNewView` (an unsolicited NEW-VIEW arriving over the wire),
   * `importSyncState` (a NEW-VIEW-shaped claim arriving out of band from a
   * sync peer) and `#isPermitted` (the quorum a leader says it entered on) —
   * all are "someone claims this view is justified", and none may be believed
   * without doing this check. Use only what this returns: the input may hold
   * junk alongside a genuine quorum.
   */
  async #verifyViewChangeQuorum(view: bigint, viewChanges: ViewChangeMessage[]): Promise<ViewChangeMessage[] | null> {
    if (viewChanges.length > this.#validators.size) return null
    const verified = new Map<string, ViewChangeMessage>()

    for (const vc of viewChanges) {
      if (vc.newView !== view) continue

      const hex = toHex(vc.from)
      if (verified.has(hex)) continue // dedup by sender

      if (await this.#verifyViewChange(vc)) verified.set(hex, vc)
    }

    return verified.size >= this.#validators.quorumSize() ? [...verified.values()] : null
  }

  /** Whether a VIEW-CHANGE is from a validator, signed over the certificate it
   *  carries, and that certificate is genuine. */
  async #verifyViewChange(vc: ViewChangeMessage): Promise<boolean> {
    if (!this.#validators.has(vc.from)) return false
    const digest = await preparedDigest(vc.prepared)
    if (!(await this.#verifyVote('view-change', vc.newView, vc.sequence, digest, vc.signature, vc.from))) return false
    return !vc.prepared || this.#verifyCertificate(vc.prepared, vc.newView)
  }

  /**
   * Whether `cert` proves that a quorum prepared its block in a view before
   * `beforeView`: the block (header and body) is the one the digest names, and
   * `n - f` distinct validators signed a PREPARE for exactly that round.
   */
  async #verifyCertificate(cert: PreparedCertificate, beforeView: bigint): Promise<boolean> {
    if (cert.view >= beforeView) return false
    if (cert.prepares.length > this.#validators.size) return false
    if (!(await hasValidBody(cert.block))) return false
    if (!equal(await hash(this.#serializeBlockHeader(cert.block)), cert.digest)) return false

    const votes = new Map(cert.prepares
      .filter((p) => p.view === cert.view && p.sequence === cert.sequence && equal(p.digest, cert.digest))
      .filter((p) => this.#validators.has(p.from))
      .map((p) => [toHex(p.from), p])) // one per sender
    const valid = await Promise.all([...votes.values()].map((p) =>
      this.#verifyVote('prepare', p.view, p.sequence, p.digest, p.signature, p.from)))
    return valid.filter(Boolean).length >= this.#validators.quorumSize()
  }

  /** Keep `cert` if it is newer than the one we have. */
  #recordPrepared(cert: PreparedCertificate): void {
    const current = this.#prepared
    if (current) {
      const ahead = cert.block.header.number - current.block.header.number
      if (ahead < 0n || (ahead === 0n && cert.view <= current.view)) return
    }
    this.#prepared = cert
  }

  // ── Vote memory (raijin#69) ─────────────────────────────────────────

  /** Whether voting for this block would contradict a vote already cast in the
   *  current view. */
  #mayVoteFor(number: bigint, digest: Uint8Array): boolean {
    const last = this.#vote
    if (!last || last.view !== this.#view || number > last.number) return true
    return number === last.number && equal(digest, last.digest)
  }

  /**
   * Make this node's votes durable. Awaited before anything is sent that a
   * restarted node must not contradict: a proposal, PREPARE, COMMIT or
   * VIEW-CHANGE. False if that failed, in which case it must not be sent.
   */
  async #remember(): Promise<boolean> {
    const store = this.#voteStore
    if (!store) return true
    const record: VoteRecord = {
      view: this.#view,
      viewChangeTarget: this.#viewChangeTarget,
      viewJustification: this.#viewJustification,
      sequence: this.#sequence,
      vote: this.#vote,
      prepared: this.#prepared,
      finalized: this.#lastFinalizedNumber,
      validators: this.#validators.all(),
    }
    const bytes = encodeMessage(record)
    const saved = this.#saving.then(() => store.save(bytes)).then(() => true, () => false)
    this.#saving = saved
    return saved
  }

  /**
   * Switch to the configured validator set, if it has changed. Only called when
   * a block has become final, or before the engine first starts. Signatures
   * made under one set mean nothing to another, so in the middle of a round the
   * change would hide a block that is already final somewhere. Everything
   * collected under the old set goes, the certificate included: its block is
   * final for everyone who has switched.
   */
  #adoptValidators(): void {
    const next = this.#configuredValidators.all()
    if (sameKeys(next, this.#validators.all())) return
    this.#validators = new ValidatorSet(next)
    this.#prepared = null
    this.#viewChanges.clear()
    this.#pendingPrepares.clear()
    this.#pendingCommits.clear()
    this.#pendingPrePrepares.clear()
  }

  // ── Prepare/Commit collection ───────────────────────────────────────

  async #addPrepare(msg: PrepareMessage): Promise<void> {
    if (msg.view !== this.#view) return // counted per view; this one is over
    if (!this.#validators.has(msg.from)) return // our own, if we are not in the set
    const key = this.#roundKey(msg.sequence, msg.digest)
    if (!this.#prepares.has(key)) {
      this.#prepares.set(key, new Map())
    }
    // Dedup by sender: keyed by validator hex, so a resend or a buffered
    // replay of the same vote never counts twice toward quorum.
    this.#prepares.get(key)!.set(toHex(msg.from), msg)

    // Check quorum
    if (this.#prepares.get(key)!.size >= this.#validators.quorumSize()) {
      await this.#onPrepared(msg)
    }
  }

  /** Whether a vote is for the very block this node is deciding on. A quorum
   *  for some other block says nothing about ours. */
  #isForPending(vote: PrepareMessage | CommitMessage): boolean {
    return vote.sequence === this.#sequence
      && this.#pendingDigest !== null
      && equal(vote.digest, this.#pendingDigest)
  }

  async #onPrepared(vote: PrepareMessage): Promise<void> {
    if (this.#phase !== PBFTPhase.PrePrepared || !this.#pendingBlock) return
    if (!this.#isForPending(vote) || !this.#votesIn(vote.view)) return
    this.#phase = PBFTPhase.Prepared
    const { view, sequence, digest } = vote

    // Record the certificate before the COMMIT below goes out: a block we
    // voted to commit must never be missing from a later VIEW-CHANGE of ours.
    this.#recordPrepared({
      view,
      sequence,
      digest,
      block: copyBlock(this.#pendingBlock),
      prepares: [...this.#prepares.get(this.#roundKey(sequence, digest))!.values()],
    })

    if (!this.#isValidator()) {
      // No COMMIT of our own to count, but there may be a quorum already.
      const commits = this.#commits.get(this.#roundKey(sequence, digest))
      if (commits && commits.size >= this.#validators.quorumSize()) await this.#onCommitted(vote)
      return
    }

    // Sign the digest and send COMMIT (signed before saving, like a PREPARE)
    const signature = await this.#signVote('commit', view, sequence, digest)
    if (!(await this.#remember())) return
    if (!this.#votesIn(view)) return
    const commit: CommitMessage = { type: 'commit', view, sequence, digest, from: this.#identity, signature }
    this.#transport.broadcast(commit)
    await this.#addCommit(commit)
  }

  async #addCommit(msg: CommitMessage): Promise<void> {
    if (msg.view !== this.#view) return
    if (!this.#validators.has(msg.from)) return
    const key = this.#roundKey(msg.sequence, msg.digest)
    if (!this.#commits.has(key)) {
      this.#commits.set(key, new Map())
    }
    this.#commits.get(key)!.set(toHex(msg.from), msg)

    // Check quorum
    if (this.#commits.get(key)!.size >= this.#validators.quorumSize()) {
      await this.#onCommitted(msg)
    }
  }

  async #onCommitted(vote: PrepareMessage | CommitMessage): Promise<void> {
    if (this.#phase !== PBFTPhase.Prepared) return
    if (!this.#pendingBlock || !this.#isForPending(vote)) return
    this.#phase = PBFTPhase.Committed

    // Defense in depth, independent of the ordering fix above (raijin#47):
    // refuse to apply a block that isn't the immediate successor of the one
    // this node last finalized, or whose parent hash doesn't match its
    // current chain tip. The early-PRE-PREPARE buffering in
    // `#handlePrePrepare` is what's SUPPOSED to make this unreachable in
    // practice, but this check does not depend on that ordering logic
    // having been applied correctly, here or on any future code path that
    // reaches `#onCommitted` (e.g. a bug in view-change carry-forward, or a
    // consensus round adopted via `importSyncState`) — it re-derives the
    // same guarantee straight from the block itself.
    if (this.#pendingBlock.header.number !== this.#lastFinalizedNumber + 1n) {
      throw new Error(
        `PBFTConsensus#onCommitted: refusing to apply block ${this.#pendingBlock.header.number} `
        + `-- expected ${this.#lastFinalizedNumber + 1n} (last finalized: ${this.#lastFinalizedNumber})`,
      )
    }
    if (!equal(this.#pendingBlock.header.parentHash, this.#lastFinalizedHash)) {
      throw new Error(
        `PBFTConsensus#onCommitted: refusing to apply block ${this.#pendingBlock.header.number} `
        + `-- its parentHash does not match this node's current chain tip`,
      )
    }

    // Apply-and-finalize is tracked *in full* under `#applyingBlock` --- not
    // just the `StateMachine.applyBlock` call, but everything through the
    // `onBlockFinalized` notification below (raijin#51). An earlier version
    // of this only wrapped the `applyBlock` call itself, on the theory that
    // once that promise settled the store was in a consistent, fully-applied
    // state and so safe to snapshot. That's true of the STORE, but
    // `whenIdle`'s actual job is to make `ValidatorNode.exportSyncState`
    // safe, and that also reads `ValidatorNode#latestBlock` -- which is only
    // set once the `onBlockFinalized` handler below runs, several `await`s
    // *after* `applyBlock` resolves (stateRoot, receiptRoot, `blockHash`). A
    // caller racing `whenIdle` against those intervening awaits could -- and
    // in the issue's repro, reliably did, 25/25 -- resume right after
    // `applyBlock` settles, see a store that already reflects block N+1, and
    // pair it with a `latestBlock` that still said N. Awaiting the whole
    // sequence below closes that gap: `whenIdle` cannot return until this
    // node's own bookkeeping (`#lastFinalizedNumber`/`#lastFinalizedHash`)
    // and every `onBlockFinalized` listener (including the one that sets
    // `ValidatorNode#latestBlock`) have already run.
    const block = this.#pendingBlock
    this.#applyingBlock = this.#finishCommit(block, vote.digest)
    try {
      await this.#applyingBlock
    } finally {
      this.#applyingBlock = null
    }
  }

  /**
   * The apply-through-notify tail of `#onCommitted`, run for the block that
   * just reached a COMMIT quorum. Split out so the whole sequence -- not
   * just the `StateMachine.applyBlock` call -- can be tracked as a single
   * promise under `#applyingBlock` (see its call site above and raijin#51).
   */
  async #finishCommit(block: Block, digest: Uint8Array): Promise<void> {
    const receipts = await this.#stateMachine.applyBlock(block)

    // The digest agreed upon during PRE-PREPARE/PREPARE/COMMIT was
    // necessarily computed *before* execution (state root/receipt root
    // can't be known ahead of running the block) — the header carried
    // zero-filled placeholders for those fields. Now that we've actually
    // executed the block, fill in the real values. This doesn't change the
    // already-agreed digest (nothing re-verifies it after this point); it
    // only affects the finalized block object used for chain linkage
    // (BlockProducer#advance hashes this completed header with `blockHash`
    // to get the next block's parentHash, so the link covers the executed
    // result as well as the proposal) and for fork/convergence detection in
    // the test harness.
    block.header.stateRoot = await this.#stateMachine.stateRoot()
    block.header.receiptRoot = await this.#computeReceiptRoot(receipts)

    // This node has now genuinely observed this exact block applied to its
    // own state, in order, on the right parent -- advance the chain tip the
    // guard above checks against. Computed from the now-COMPLETE header
    // (real stateRoot/receiptRoot filled in above), the same bytes
    // `BlockProducer.advance` hashes for the next block's `parentHash` —
    // using the placeholder-zeroed header here would compute a hash the
    // real chain never produces, and the very next block would then fail
    // this same parent-hash check.
    //
    // Nothing may run between this and `#adoptValidators` below: a vote record
    // saved there would pair the new height with the old set.
    const finalizedHash = await blockHash(block)
    this.#lastFinalizedNumber = block.header.number
    this.#lastFinalizedDigest = digest
    this.#lastFinalizedHash = finalizedHash

    const finalizedSequence = this.#sequence

    // Notify listeners
    for (const handler of this.#onBlockFinalized) {
      handler(block, receipts)
    }

    // Reset for next round
    this.#phase = PBFTPhase.Idle
    this.#pendingBlock = null
    this.#pendingDigest = null
    this.#pendingPrePrepare = null
    this.#prepares.clear()
    this.#commits.clear()
    // `#prepared` stays: peers may not have finalized this block yet, and the
    // next leader has to hear about it from someone (raijin#68).

    this.#adoptValidators()

    // A PRE-PREPARE for the round right after this one may have arrived
    // while we were still finishing this round and been buffered rather
    // than accepted (see `#handlePrePrepare` and `#pendingPrePrepares`'s
    // docs, raijin#47). Now that we're idle again, replay it through the
    // normal, fully-verifying `#handlePrePrepare` path -- nothing here is
    // trusted merely because it was buffered.
    const nextKey = this.#bufferKey(this.#view, finalizedSequence + 1n)
    const bufferedPrePrepare = this.#pendingPrePrepares.get(nextKey)
    if (bufferedPrePrepare) {
      this.#pendingPrePrepares.delete(nextKey)
      await this.#handlePrePrepare(bufferedPrePrepare.from, bufferedPrePrepare)
    }

    // If we're the leader, schedule next block
    if (this.isLeader) {
      this.#startBlockTimer()
    }
    this.#resetViewTimer()
  }

  /** Merkle root over the block's transaction receipts. */
  async #computeReceiptRoot(receipts: TransactionReceipt[]): Promise<Uint8Array> {
    const leaves = await Promise.all(receipts.map((r) => hash(encodeReceipt(r))))
    return merkleRoot(leaves)
  }

  // ── View changes ────────────────────────────────────────────────────

  /**
   * Leave the current view and ask for `wanted`, or for a view already asked
   * for if that is higher: having told others that it is past a view, this node
   * must not go back to it.
   */
  async #requestViewChange(wanted = this.#view + 1n): Promise<void> {
    // Not a validator: nobody counts our request, so we go on following this
    // view until the validators leave it.
    if (!this.#isValidator()) return this.#startViewTimer()

    const newView = wanted > this.#viewChangeTarget ? wanted : this.#viewChangeTarget
    const sequence = this.#sequence
    // From this line on we no longer vote in any view before `newView`, so
    // `#prepared` is final as far as those views are concerned.
    this.#viewChangeTarget = newView

    const validators = this.#validators
    if (!(await this.#remember())) {
      if (this.#running && this.#view < newView) this.#armViewChangeRetry(newView)
      return
    }

    const prepared = this.#prepared
    const digest = await preparedDigest(prepared)
    const signature = await this.#signVote('view-change', newView, sequence, digest)
    if (!this.#running || this.#view >= newView) return
    if (this.#validators !== validators) { // a block became final meanwhile
      this.#armViewChangeRetry(newView)
      return
    }
    const msg: ViewChangeMessage = {
      type: 'view-change',
      newView,
      sequence,
      prepared,
      from: this.#identity,
      signature,
    }
    this.#transport.broadcast(msg)

    // Also count our own view-change
    await this.#countViewChange(msg)

    // If that alone didn't complete the view change -- no quorum yet, e.g.
    // this node is on the healthy side of a partition, or it's simply the
    // first of possibly several honest nodes to time out -- `#doViewChange`
    // never ran, and so never re-armed the view timer either (see
    // raijin#48). Without doing so here, this node would send exactly one
    // VIEW-CHANGE for the rest of its life and then wait forever, even long
    // after a partition heals or a slow peer catches up. Re-arm with
    // backoff, still targeting `newView`: if a view change completes by any
    // means in the meantime (this node reaching quorum later, or adopting
    // an unsolicited but properly quorum-backed NEW-VIEW, or catching up via
    // `importSyncState`), `this.#view` will already have reached or passed
    // `newView` by the time the retry fires, making it a no-op.
    if (this.#view < newView) {
      this.#armViewChangeRetry(newView)
    }
  }

  /**
   * Re-arm after a VIEW-CHANGE this node sent did not, by itself, complete a
   * view change (see `#requestViewChange`, raijin#48). Backs off
   * exponentially from `#viewTimeout` (capped at `MAX_VIEW_CHANGE_BACKOFF_MS`)
   * and keeps retrying -- re-sending a VIEW-CHANGE for the same
   * `targetView` -- until either this node observes `targetView` (or a
   * later view) actually installed, or it stops running.
   */
  #armViewChangeRetry(targetView: bigint): void {
    if (this.#viewTimer) this.#timer.clear(this.#viewTimer)
    this.#viewChangeBackoffMs = Math.min(
      (this.#viewChangeBackoffMs ?? this.#viewTimeout) * 2,
      MAX_VIEW_CHANGE_BACKOFF_MS,
    )
    this.#viewTimer = this.#timer.set(this.#viewChangeBackoffMs, () => {
      if (!this.#running) return
      if (this.#view >= targetView) return // already installed (or superseded) -- nothing to retry
      this.#requestViewChange()
    })
  }

  /**
   * Enter `newView`, for which `#viewChanges` holds a verified quorum.
   *
   * If this node leads it, it re-proposes the block its quorum obliges it to
   * (see `permits`), or failing that one it prepared itself, without waiting
   * for a `propose()` call. Only a block at the next height counts: one at or
   * behind our finalized head has nothing left to decide (raijin#50). With
   * nothing to carry, normal block production resumes.
   *
   * `mayPropose` false suppresses the re-proposal (see `importSyncState`).
   */
  async #doViewChange(newView: bigint, mayPropose = true): Promise<void> {
    // Copied before the wait below, during which a sender may ask for a later
    // view, or the validators may change, and `#viewChanges` loses entries.
    // Peers still on this height can use it.
    const justifying = [...(this.#viewChanges.get(newView.toString())?.values() ?? [])]

    // A block that reached its COMMIT quorum is decided; let it finish
    // applying before the round it belongs to is cleared.
    if (this.#applyingBlock) await this.whenIdle()
    if (newView <= this.#view) return

    // Keep the quorum that justifies `newView`, because `#viewChanges` is
    // cleared below — this is the durable copy `exportSyncState` hands to a
    // rejoining/behind peer (see `#viewJustification`'s docs). Populated
    // either by a quorum won live through `#handleViewChange`, or (for
    // `importSyncState`) by the externally-supplied quorum it seeds into
    // `#viewChanges` after independently verifying it — both are real,
    // verified quorums by the time they reach here.
    this.#viewJustification = justifying

    // Announce the completed view change (raijin#53): previously nothing
    // ever produced a NEW-VIEW message, so a node on the far side of a
    // (now-healed) partition had no way to learn a quorum had already
    // formed elsewhere except by independently assembling its own -- which
    // a permanent minority can never do. Broadcasting here means every
    // reachable peer converges the moment this completes, without waiting
    // for it to first probe us with a (now-stale, silently-ignored)
    // VIEW-CHANGE of its own -- `#handleViewChange`'s reply-on-stale path
    // above is the fallback for whenever this broadcast itself is dropped.
    if (this.#viewJustification.length > 0) {
      this.#transport.broadcast({
        type: 'new-view',
        view: newView,
        viewChanges: [...this.#viewJustification],
      })
    }

    this.#view = newView
    this.#viewOpened = false
    this.#phase = PBFTPhase.Idle
    this.#pendingBlock = null
    this.#pendingDigest = null
    this.#pendingPrePrepare = null
    this.#prepares.clear()
    this.#commits.clear()
    this.#viewChanges.clear()
    // Buffered votes were all scoped to `msg.view === <old #view>` when
    // buffered (see `#handlePrepare`/`#handleCommit`), so none of them can
    // ever be replayed once the view has moved on. Same for a buffered
    // early PRE-PREPARE (see `#handlePrePrepare`, raijin#47) — it was only
    // ever accepted from the leader of the OLD view, and view-change carries
    // the prepared block forward through its certificate instead, not through
    // anything sitting in this buffer.
    this.#pendingPrepares.clear()
    this.#pendingCommits.clear()
    this.#pendingPrePrepares.clear()

    const next = this.#lastFinalizedNumber + 1n
    const own = this.#prepared?.block.header.number === next ? this.#prepared : null
    // Not if we have asked for a later view meanwhile: then we take no part here.
    const carried = this.isLeader && mayPropose && this.#votesIn(newView)
      ? latestPrepared(this.#viewJustification, next) ?? own
      : null

    // Claims the round right away, so a handler below cannot propose first.
    let reProposal: Promise<void> | null = null
    if (carried) {
      if (carried.sequence > this.#sequence) this.#sequence = carried.sequence
      reProposal = this.#openRound(copyBlock(carried.block), carried.digest)
    }

    for (const handler of this.#onViewChange) {
      handler(newView)
    }

    if (reProposal) await reProposal
    else if (this.isLeader) this.#startBlockTimer()
    this.#resetViewTimer()
  }

  // ── Timers ──────────────────────────────────────────────────────────

  #startBlockTimer(): void {
    if (this.#blockTimer) this.#timer.clear(this.#blockTimer)
    this.#blockTimer = this.#timer.set(this.#blockTime, () => {
      // Leader: time to propose (caller provides the block via propose())
      // In practice, the ValidatorNode polls the mempool and calls propose()
    })
  }

  #startViewTimer(): void {
    if (this.#viewTimer) this.#timer.clear(this.#viewTimer)
    // Every call site of `#startViewTimer` (directly, or via
    // `#resetViewTimer`) represents genuine progress -- a propose, an
    // accepted PRE-PREPARE, a finalized block, a completed view change --
    // so any view-change retry backoff that was building up (see
    // `#armViewChangeRetry`, raijin#48) no longer applies; the next stall,
    // if any, starts fresh from `#viewTimeout`.
    this.#viewChangeBackoffMs = null
    this.#viewTimer = this.#timer.set(this.#viewTimeout, () => {
      // Timeout: leader hasn't proposed. Request view change.
      this.#requestViewChange()
    })
  }

  #resetViewTimer(): void {
    this.#startViewTimer()
  }

  // ── Out-of-order PREPARE/COMMIT buffering ──────────────────────────

  /** The key `#pendingPrepares`/`#pendingCommits` are bucketed by. */
  #bufferKey(view: bigint, sequence: bigint): string {
    return `${view.toString()}:${sequence.toString()}`
  }

  /** Buffer one authenticated, out-of-order PREPARE or COMMIT, deduped by
   *  sender (same rule as the live `#prepares`/`#commits` maps: a resend
   *  must not occupy two slots or count twice once replayed), and limited to
   *  `MAX_BUFFERED_SEQUENCES` per sender. */
  #bufferVote<M extends PrepareMessage | CommitMessage>(
    buffer: Map<string, Map<string, M>>,
    from: Uint8Array,
    msg: M,
  ): void {
    const key = this.#bufferKey(msg.view, msg.sequence)
    const sender = toHex(from)
    const others = [...buffer].filter(([k, votes]) => k !== key && votes.has(sender))
    if (others.length >= MAX_BUFFERED_SEQUENCES) return
    if (!buffer.has(key)) buffer.set(key, new Map())
    buffer.get(key)!.set(sender, msg)
  }

  /**
   * Remove and return the votes buffered for (view, sequence), the round now
   * being entered. Of the rest only the next round's can still be useful.
   */
  #takeBuffered(view: bigint, sequence: bigint): { prepares: PrepareMessage[]; commits: CommitMessage[] } {
    const key = this.#bufferKey(view, sequence)
    const nextKey = this.#bufferKey(view, sequence + 1n)
    const take = <M>(buffer: Map<string, Map<string, M>>): M[] => {
      const votes = [...(buffer.get(key)?.values() ?? [])]
      for (const k of [...buffer.keys()]) if (k !== nextKey) buffer.delete(k)
      return votes
    }
    return { prepares: take(this.#pendingPrepares), commits: take(this.#pendingCommits) }
  }

  /**
   * Replay PREPARE/COMMIT messages that arrived for (view, sequence) before
   * this node had accepted the PRE-PREPARE that makes them meaningful (see
   * `#handlePrepare`/`#handleCommit`). Called from `#handlePrePrepare` right
   * after the PRE-PREPARE is accepted.
   *
   * Prepares are replayed before commits: a commit only means anything once
   * we've counted enough prepares to reach `Prepared` ourselves (see
   * `#onCommitted`'s phase guard), so replaying commits first would let an
   * already-complete commit quorum arrive while we're still `PrePrepared`
   * and be silently dropped by that guard, with nothing left to re-trigger
   * it once we do reach `Prepared`.
   */
  async #replayBuffered(view: bigint, sequence: bigint): Promise<void> {
    const { prepares, commits } = this.#takeBuffered(view, sequence)
    for (const msg of prepares) await this.#addPrepare(msg)
    for (const msg of commits) await this.#addCommit(msg)
  }

  // ── Helpers ─────────────────────────────────────────────────────────

  /**
   * Whether this node may vote. One that is not in the set in use, such as a
   * validator that has been removed, follows the others without voting: it
   * finalizes on their quorum alone, and its own votes must not stand in for one
   * of them.
   */
  #isValidator(): boolean {
    return this.#validators.has(this.#identity)
  }

  /** Whether this node is in `view` and has not asked to leave it. */
  #votesIn(view: bigint): boolean {
    return view === this.#view && this.#viewChangeTarget <= view
  }

  /** The key `#prepares`/`#commits` are bucketed by. */
  #roundKey(sequence: bigint, digest: Uint8Array): string {
    return `${sequence}:${toHex(digest)}`
  }

  /** Header bytes the consensus digest is taken over. Shared with
   *  `blockHash`, so the bytes nodes agree on and the bytes that link a block
   *  to its child are the same bytes. */
  #serializeBlockHeader(block: Block): Uint8Array {
    return encodeBlockHeader(block.header)
  }

  /**
   * The bytes of one vote (see `voteDigest`).
   *
   * `chainId` and the validator-set `epoch` come from *this* node, never from
   * the message. That is what makes them scope rather than metadata: a peer
   * cannot tell us which chain or which set its vote should count under, it
   * can only produce a signature that either matches ours or does not.
   */
  async #voteBytes(
    phase: VotePhase,
    view: bigint,
    sequence: bigint,
    digest: Uint8Array,
  ): Promise<Uint8Array> {
    return voteDigest({
      phase,
      chainId: this.#chainId,
      epoch: await this.#validators.epoch(),
      view,
      sequence,
      digest,
    })
  }

  /** Sign one vote over its domain-separated payload (see `voteDigest`). */
  async #signVote(
    phase: VotePhase,
    view: bigint,
    sequence: bigint,
    digest: Uint8Array,
  ): Promise<Uint8Array> {
    return this.#sign(await this.#voteBytes(phase, view, sequence, digest))
  }

  /** Verify one vote's signature against the claimed signer. */
  async #verifyVote(
    phase: VotePhase,
    view: bigint,
    sequence: bigint,
    digest: Uint8Array,
    signature: Uint8Array,
    signer: Uint8Array,
  ): Promise<boolean> {
    const validators = this.#validators
    const bytes = await this.#voteBytes(phase, view, sequence, digest)
    const valid = await this.#verify.verify(signer, signature, bytes)
    return valid && this.#validators === validators // not if the set changed meanwhile
  }
}
