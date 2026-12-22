/**
 * Consensus types for Raijin PBFT.
 */

import type { Block, Transaction, GenesisConfig } from '@johnhenry/raijin-core'

// ── Network transport interface ───────────────────────────────────────

/**
 * Transport-agnostic message sending, typed over message OBJECTS.
 *
 * In-process transports can pass objects straight through. A transport that
 * crosses a process boundary must not `JSON.stringify` them (`bigint` throws,
 * `Uint8Array` is mangled): implement the byte-level `BytesTransport` and wrap
 * it with `codecTransport(inner)`, which encodes/decodes at this boundary with
 * the canonical codec (`encodeMessage`/`decodeMessage` in core).
 *
 * Whatever the transport, `onMessage`'s `from` must be the AUTHENTICATED peer
 * key, never a value read from the payload.
 */
export interface NetworkTransport {
  /** Broadcast a message to all peers. */
  broadcast(message: ConsensusMessage): void
  /** Send a message to a specific peer. */
  send(to: Uint8Array, message: ConsensusMessage): void
  /** Register a handler for incoming messages. */
  onMessage(handler: (from: Uint8Array, msg: ConsensusMessage) => void): void
}

// ── Timer interface (injectable for testing) ──────────────────────────

export interface ConsensusTimer {
  set(ms: number, callback: () => void): TimerHandle
  clear(handle: TimerHandle): void
}

export type TimerHandle = unknown

// ── Consensus messages ────────────────────────────────────────────────

export type ConsensusMessage =
  | PrePrepareMessage
  | PrepareMessage
  | CommitMessage
  | ViewChangeMessage
  | NewViewMessage
  | TxGossipMessage
  | GenesisRequestMessage
  | GenesisResponseMessage

/**
 * Not a consensus vote: a transaction relayed between validators so one
 * submitted to a follower reaches the leader's mempool (see
 * `ValidatorNode`'s `gossip` option). `PBFTConsensus` ignores it; it rides
 * the same `NetworkTransport` so no second channel is needed.
 */
export interface TxGossipMessage {
  type: 'tx-gossip'
  tx: Transaction
  /** Hops travelled so far (the originating node sends 1). */
  hops: number
}

/** Ask peers for their genesis config (see `ValidatorNode.fetchGenesis`). */
export interface GenesisRequestMessage {
  type: 'genesis-request'
}

/**
 * A peer's genesis config. Untrusted until it hashes to the out-of-band
 * expected genesis hash.
 */
export interface GenesisResponseMessage {
  type: 'genesis-response'
  genesis: GenesisConfig
}

export interface PrePrepareMessage {
  type: 'pre-prepare'
  view: bigint
  sequence: bigint
  block: Block
  digest: Uint8Array
  /** The proposing leader's public key. */
  from: Uint8Array
  /** Signature by `from` over `voteDigest({ phase: 'pre-prepare', chainId,
   *  epoch, view, sequence, digest })`. Verified before the proposal is
   *  accepted — without it, a proposal is authenticated only by whatever
   *  `from` the transport supplies, so any transport that does not itself
   *  authenticate peers (a relay, a gossip hub, a signalling server
   *  forwarding a self-declared id) could inject blocks.
   *
   *  `chainId` and `epoch` are not on the wire: each node supplies its own,
   *  so a vote from a different chain or a different validator set fails to
   *  verify rather than arriving with its scope self-declared. */
  signature: Uint8Array
  /**
   * The VIEW-CHANGE quorum the leader entered `view` on, carried by the first
   * proposal of every view after view 0 and empty otherwise. It is the proof
   * that the leader re-proposed what it had to: each follower collects its own
   * quorum, which may name a prepared block the leader never heard of (or the
   * reverse), so it needs the leader's to tell an honest choice from an
   * ignored certificate. Not covered by `signature` -- every entry carries its
   * own, and ANY valid quorum for `view` is sufficient evidence.
   */
  viewChanges: ViewChangeMessage[]
}

export interface PrepareMessage {
  type: 'prepare'
  view: bigint
  sequence: bigint
  digest: Uint8Array
  from: Uint8Array
  /** Signature by `from` over `voteDigest({ phase: 'prepare', chainId, epoch,
   *  view, sequence, digest })`. Verified before counting toward quorum. The
   *  phase tag, chain, validator-set epoch, view and sequence are all inside
   *  the signed bytes, so the vote cannot be replayed as a COMMIT, onto
   *  another chain, across a membership change, or into another view or
   *  sequence. */
  signature: Uint8Array
}

export interface CommitMessage {
  type: 'commit'
  view: bigint
  sequence: bigint
  digest: Uint8Array
  from: Uint8Array
  /** Signature by `from` over `voteDigest({ phase: 'commit', chainId, epoch,
   *  view, sequence, digest })`. */
  signature: Uint8Array
}

/**
 * Proof that a quorum PREPAREd `block` in `view`: the block itself plus the
 * signed PREPAREs, so anyone can check it without trusting who sent it.
 */
export interface PreparedCertificate {
  /** The view the block was prepared in. */
  view: bigint
  /** The sequence it was prepared at. */
  sequence: bigint
  /** The consensus digest of `block`, as proposed. */
  digest: Uint8Array
  /** The block as proposed, i.e. before execution filled in its
   *  `stateRoot`/`receiptRoot`, so that it still hashes to `digest`. */
  block: Block
  /** PREPAREs for (`view`, `sequence`, `digest`) from `n - f` distinct validators. */
  prepares: PrepareMessage[]
}

export interface ViewChangeMessage {
  type: 'view-change'
  newView: bigint
  sequence: bigint
  /** The sender's latest prepared certificate -- kept even after the block is
   *  finalized, since the new leader may not have finalized it -- or null if
   *  it never prepared a block. */
  prepared: PreparedCertificate | null
  from: Uint8Array
  /** Signature by `from` over `voteDigest({ phase: 'view-change', chainId,
   *  epoch, view: newView, sequence, digest: await preparedDigest(prepared) })`,
   *  so a leader cannot strip or swap the certificate. Verified
   *  before counting toward a NEW-VIEW quorum. Replay of an old VIEW-CHANGE
   *  *within* one chain and epoch is stopped by the monotonic view check in
   *  the handler, not by the signature. */
  signature: Uint8Array
}

export interface NewViewMessage {
  type: 'new-view'
  view: bigint
  viewChanges: ViewChangeMessage[]
}

// ── Vote memory ───────────────────────────────────────────────────────

/**
 * Where a validator keeps what it has voted for: one opaque record, overwritten
 * before every vote it sends. `save` must not resolve until the record would
 * survive a crash. If it rejects, the vote is not sent.
 */
export interface VoteStore {
  load(): Promise<Uint8Array | null>
  save(record: Uint8Array): Promise<void>
}

// ── Sync / catch-up ────────────────────────────────────────────────────

/**
 * Everything a rejoining or freshly-restarted node needs to catch up on the
 * consensus view/round it missed, taken from a currently-running peer (see
 * `PBFTConsensus.exportSyncState`/`importSyncState`).
 *
 * Deliberately holds *messages*, not conclusions: `viewChangeJustification`
 * is the actual signed VIEW-CHANGE quorum, not just "trust me, it's view 5",
 * and `prePrepare`/`prepares`/`commits` are the actual signed votes for the
 * round in flight, not a summary of them. `importSyncState` re-verifies
 * every signature in here exactly as if each had arrived over the wire —
 * catching up is not a reason to trust a peer any more than a live message
 * from it would be.
 */
export interface ConsensusSyncState {
  /** The view this snapshot was taken in. */
  view: bigint
  /**
   * The signed VIEW-CHANGE quorum that justifies `view` being the current
   * view. Empty for view 0 (the genesis view needs no justification —
   * every node starts there). Each message carries its sender's prepared
   * certificate, so the importing node can also check what the view's leader
   * was obliged to re-propose.
   */
  viewChangeJustification: ViewChangeMessage[]
  /**
   * The exporting node's latest prepared certificate. A node that restarted
   * has lost its own, and would otherwise tell the next view change that it
   * never prepared anything.
   */
  prepared: PreparedCertificate | null
  /**
   * The sequence number of the round in flight, if `prePrepare` is set;
   * otherwise the exporting node's last *finalized* sequence (i.e. it was
   * idle between rounds when the snapshot was taken).
   */
  sequence: bigint
  /**
   * The accepted PRE-PREPARE for `sequence` in `view`, if the exporting
   * node has seen one and the round hasn't finalized yet. Lets the
   * rejoining node participate in the round already underway instead of
   * only being able to join at the next one. Null when idle between rounds.
   */
  prePrepare: PrePrepareMessage | null
  /** Every signed PREPARE the exporting node holds for `prePrepare`'s digest. */
  prepares: PrepareMessage[]
  /** Every signed COMMIT the exporting node holds for `prePrepare`'s digest. */
  commits: CommitMessage[]
}

// ── PBFT phase ────────────────────────────────────────────────────────

export enum PBFTPhase {
  Idle = 'idle',
  PrePrepared = 'pre-prepared',
  Prepared = 'prepared',
  Committed = 'committed',
}
