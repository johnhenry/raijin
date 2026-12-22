import { describe, it, expect, beforeEach, vi } from 'vitest'

import { StateMachine, InMemoryStateStore, hash, encodeBlockHeader, blockHash, type Block } from '@johnhenry/raijin-core'
import { PBFTConsensus, ValidatorSet, PBFTPhase, voteDigest, preparedDigest } from '../src/index.js'
import type { NewViewMessage, PrePrepareMessage, PreparedCertificate, ViewChangeMessage } from '../src/types.js'
import { MockNetwork, DeterministicNetwork, MockTimer, mockVerifier, mockSign, makeTestKey, makeCertificate, EMPTY_TX_ROOT } from './helpers.js'

/** Create a minimal valid block. */
function makeBlock(number: bigint, proposer: Uint8Array): Block {
  return {
    header: {
      number,
      parentHash: new Uint8Array(32),
      stateRoot: new Uint8Array(32),
      txRoot: EMPTY_TX_ROOT,
      receiptRoot: new Uint8Array(32),
      timestamp: Date.now(),
      proposer,
    },
    transactions: [],
    signatures: [],
  }
}

/**
 * The digest PBFT agrees on: `H(encodeBlockHeader(header))`.
 *
 * This used to be a hand-copied reimplementation of the header layout, which
 * is the one thing a test of a commitment must not be — it kept passing while
 * silently pinning a *second* definition of the canonical bytes. It calls the
 * shipped encoder now, so a change to the header format shows up here as
 * changed digests rather than as agreement with an encoder nobody runs.
 */
async function computeDigest(block: Block): Promise<Uint8Array> {
  return hash(encodeBlockHeader(block.header))
}

/** The chain these tests run on. Consensus has no default — see PBFTConfig. */
const TEST_CHAIN_ID = 1n

/**
 * The validator set every peer in this file is built from. `signVote` needs
 * its epoch to forge a vote that the peers will accept, the same way it needs
 * their chain id.
 */
let currentValidators: ValidatorSet

/** Sign one vote the way PBFTConsensus does: over the domain-separated
 *  payload from `voteDigest`, not over the bare block digest. */
async function signVote(
  key: Uint8Array,
  phase: 'pre-prepare' | 'prepare' | 'commit' | 'view-change',
  view: bigint,
  sequence: bigint,
  digest: Uint8Array,
  overrides: { chainId?: bigint; epoch?: Uint8Array } = {},
): Promise<Uint8Array> {
  return mockSign(key)(await voteDigest({
    phase,
    chainId: overrides.chainId ?? TEST_CHAIN_ID,
    epoch: overrides.epoch ?? await currentValidators.epoch(),
    view,
    sequence,
    digest,
  }))
}

/** A validly-signed VIEW-CHANGE from `key`. */
async function makeViewChange(
  key: Uint8Array,
  newView: bigint,
  sequence: bigint,
  prepared: PreparedCertificate | null = null,
): Promise<ViewChangeMessage> {
  return {
    type: 'view-change',
    newView,
    sequence,
    prepared,
    from: key,
    signature: await signVote(key, 'view-change', newView, sequence, await preparedDigest(prepared)),
  }
}

/** A validly-signed PRE-PREPARE from `key`. */
async function makePrePrepare(
  key: Uint8Array,
  view: bigint,
  sequence: bigint,
  block: Block,
  digest: Uint8Array,
): Promise<PrePrepareMessage> {
  return {
    type: 'pre-prepare',
    view,
    sequence,
    block,
    digest,
    from: key,
    signature: await signVote(key, 'pre-prepare', view, sequence, digest),
    viewChanges: [],
  }
}

describe('PBFTConsensus', () => {
  const key1 = makeTestKey(1)
  const key2 = makeTestKey(2)
  const key3 = makeTestKey(3)
  const key4 = makeTestKey(4)

  let network: DeterministicNetwork
  let validators: ValidatorSet

  beforeEach(() => {
    network = new DeterministicNetwork()
    validators = new ValidatorSet([key1, key2, key3, key4])
    currentValidators = validators
  })

  function createPeer(key: Uint8Array): { consensus: PBFTConsensus; timer: MockTimer } {
    const store = new InMemoryStateStore()
    const sm = new StateMachine(store, mockVerifier)
    const timer = new MockTimer()
    const transport = network.createTransport(key)

    const consensus = new PBFTConsensus({
      identity: key,
      chainId: TEST_CHAIN_ID,
      validators,
      transport,
      timer,
      stateMachine: sm,
      sign: mockSign(key),
      verify: mockVerifier,
      blockTime: 100,
      viewTimeout: 500,
    })

    return { consensus, timer }
  }

  describe('initialization', () => {
    it('starts in idle phase', () => {
      const { consensus } = createPeer(key1)
      expect(consensus.phase).toBe(PBFTPhase.Idle)
      expect(consensus.running).toBe(false)
    })

    it('key1 is leader for view 0', () => {
      const { consensus } = createPeer(key1)
      expect(consensus.isLeader).toBe(true)
    })

    it('key2 is not leader for view 0', () => {
      const { consensus } = createPeer(key2)
      expect(consensus.isLeader).toBe(false)
    })

    it('currentView starts at 0', () => {
      const { consensus } = createPeer(key1)
      expect(consensus.currentView).toBe(0n)
    })
  })

  describe('block proposal (single round)', () => {
    it('leader proposes and all peers finalize', async () => {
      // Create 4 peers
      const p1 = createPeer(key1) // leader
      const p2 = createPeer(key2)
      const p3 = createPeer(key3)
      const p4 = createPeer(key4)

      // Track finalized blocks
      const finalized: Block[] = []
      p1.consensus.onBlockFinalized((block) => finalized.push(block))
      p2.consensus.onBlockFinalized((block) => finalized.push(block))
      p3.consensus.onBlockFinalized((block) => finalized.push(block))
      p4.consensus.onBlockFinalized((block) => finalized.push(block))

      // Start all peers
      p1.consensus.start()
      p2.consensus.start()
      p3.consensus.start()
      p4.consensus.start()

      // Leader proposes
      const block = makeBlock(1n, key1)
      await p1.consensus.propose(block)

      // Deterministically drain all async message cascades
      await network.drainAll()

      // All 4 peers should finalize the block
      // (leader's propose triggers PRE-PREPARE → others send PREPARE → quorum reached → COMMIT → finalized)
      expect(finalized.length).toBe(4)
      expect(finalized[0].header.number).toBe(1n)

      // stateRoot/receiptRoot must be filled in with real, non-zero values
      // after execution (not left as the zero-filled pre-execution
      // placeholders) — and every honest peer must compute the SAME
      // stateRoot for the same block, since they all applied the same
      // transactions to the same starting state.
      const zero32 = new Uint8Array(32)
      for (const b of finalized) {
        expect(b.header.stateRoot).not.toEqual(zero32)
        expect(b.header.receiptRoot).not.toEqual(zero32)
      }
      const stateRoots = new Set(finalized.map((b) => Buffer.from(b.header.stateRoot).toString('hex')))
      expect(stateRoots.size).toBe(1)

      // Cleanup
      p1.consensus.stop()
      p2.consensus.stop()
      p3.consensus.stop()
      p4.consensus.stop()
    })

    it('non-leader cannot propose', async () => {
      const { consensus } = createPeer(key2) // not the leader
      consensus.start()

      const block = makeBlock(1n, key2)
      await expect(consensus.propose(block)).rejects.toThrow('Only the leader')

      consensus.stop()
    })
  })

  describe('Byzantine tolerance', () => {
    it('finalizes with one peer offline (3/4 = above 2f+1=3)', async () => {
      const p1 = createPeer(key1) // leader
      const p2 = createPeer(key2)
      const p3 = createPeer(key3)
      // p4 is offline — not created

      const finalized: Block[] = []
      p1.consensus.onBlockFinalized((block) => finalized.push(block))

      p1.consensus.start()
      p2.consensus.start()
      p3.consensus.start()

      const block = makeBlock(1n, key1)
      await p1.consensus.propose(block)
      await network.drainAll()

      // Should still finalize with 3/4 validators (quorum = 3)
      expect(finalized.length).toBeGreaterThanOrEqual(1)

      p1.consensus.stop()
      p2.consensus.stop()
      p3.consensus.stop()
    })

    it('does NOT finalize with two peers offline (2/4 < quorum of 3)', async () => {
      const p1 = createPeer(key1) // leader
      const p2 = createPeer(key2)
      // p3, p4 offline

      const finalized: Block[] = []
      p1.consensus.onBlockFinalized((block) => finalized.push(block))

      p1.consensus.start()
      p2.consensus.start()

      const block = makeBlock(1n, key1)
      await p1.consensus.propose(block)

      // Should NOT finalize — only 2 validators, quorum requires 3
      expect(finalized.length).toBe(0)

      p1.consensus.stop()
      p2.consensus.stop()
    })
  })

  describe('view changes', () => {
    it('triggers view change on leader timeout', () => {
      const p2 = createPeer(key2) // not the leader
      const viewChanges: bigint[] = []
      p2.consensus.onViewChange((v) => viewChanges.push(v))

      p2.consensus.start()

      // Advance past view timeout — leader hasn't proposed
      p2.timer.advance(600)

      // p2 should have requested a view change
      // (In a full network, other peers would also request and consensus would advance)
      expect(p2.consensus.currentView).toBe(0n) // Not yet changed (needs quorum)

      p2.consensus.stop()
    })
  })

  describe('state transitions', () => {
    it('progresses through phases: idle → pre-prepared → prepared → committed', async () => {
      const p1 = createPeer(key1)
      const p2 = createPeer(key2)
      const p3 = createPeer(key3)
      const p4 = createPeer(key4)

      p1.consensus.start()
      p2.consensus.start()
      p3.consensus.start()
      p4.consensus.start()

      expect(p1.consensus.phase).toBe(PBFTPhase.Idle)

      const block = makeBlock(1n, key1)
      await p1.consensus.propose(block)
      await network.drainAll()

      // After full round, should be back to Idle (committed and reset)
      expect(p1.consensus.phase).toBe(PBFTPhase.Idle)
      expect(p1.consensus.currentSequence).toBe(1n)

      p1.consensus.stop()
      p2.consensus.stop()
      p3.consensus.stop()
      p4.consensus.stop()
    })
  })

  describe('signature verification (forged messages)', () => {
    it('rejects a forged COMMIT with an invalid signature — not counted toward quorum', async () => {
      const p1 = createPeer(key1) // leader; quorum = 3 of 4
      p1.consensus.start()

      const block = makeBlock(1n, key1)
      const digest = await computeDigest(block)
      await p1.consensus.propose(block) // p1 self-prepares (1/3)

      // Bring p1 to Prepared with two genuine PREPAREs (2 + self = 3 = quorum).
      network.createTransport(key2).send(key1, {
        type: 'prepare', view: 0n, sequence: 1n, digest, from: key2,
        signature: await signVote(key2, 'prepare', 0n, 1n, digest),
      })
      network.createTransport(key3).send(key1, {
        type: 'prepare', view: 0n, sequence: 1n, digest, from: key3,
        signature: await signVote(key3, 'prepare', 0n, 1n, digest),
      })
      await network.drainAll()

      expect(p1.consensus.phase).toBe(PBFTPhase.Prepared) // p1 auto-sent its own real COMMIT (1/3)

      // Forged COMMIT claiming to be key4, with a garbage signature.
      network.createTransport(key4).send(key1, {
        type: 'commit', view: 0n, sequence: 1n, digest, from: key4,
        signature: new Uint8Array(32).fill(0xff),
      })
      await network.drainAll()
      expect(p1.consensus.phase).toBe(PBFTPhase.Prepared) // still not counted — not finalized

      // A second forged COMMIT, claiming to be key2 (who never actually sent one).
      network.createTransport(key2).send(key1, {
        type: 'commit', view: 0n, sequence: 1n, digest, from: key2,
        signature: new Uint8Array(32).fill(0x00),
      })
      await network.drainAll()
      expect(p1.consensus.phase).toBe(PBFTPhase.Prepared) // still not finalized

      // Now deliver two GENUINE commits — this is what should actually finalize it.
      network.createTransport(key2).send(key1, {
        type: 'commit', view: 0n, sequence: 1n, digest, from: key2,
        signature: await signVote(key2, 'commit', 0n, 1n, digest),
      })
      network.createTransport(key3).send(key1, {
        type: 'commit', view: 0n, sequence: 1n, digest, from: key3,
        signature: await signVote(key3, 'commit', 0n, 1n, digest),
      })
      await network.drainAll()

      expect(p1.consensus.phase).toBe(PBFTPhase.Idle) // committed and reset

      p1.consensus.stop()
    })

    it('rejects a forged PREPARE with an invalid signature — not counted toward quorum', async () => {
      const p1 = createPeer(key1) // leader; quorum = 3 of 4
      p1.consensus.start()

      const block = makeBlock(1n, key1)
      const digest = await computeDigest(block)
      await p1.consensus.propose(block) // p1 self-prepares (1/3)

      expect(p1.consensus.phase).toBe(PBFTPhase.PrePrepared)

      // Forged PREPARE claiming to be key2, garbage signature.
      network.createTransport(key2).send(key1, {
        type: 'prepare', view: 0n, sequence: 1n, digest, from: key2,
        signature: new Uint8Array(32).fill(0xaa),
      })
      await network.drainAll()
      expect(p1.consensus.phase).toBe(PBFTPhase.PrePrepared) // not counted

      // Genuine PREPARE from key2 (2/3).
      network.createTransport(key2).send(key1, {
        type: 'prepare', view: 0n, sequence: 1n, digest, from: key2,
        signature: await signVote(key2, 'prepare', 0n, 1n, digest),
      })
      await network.drainAll()
      expect(p1.consensus.phase).toBe(PBFTPhase.PrePrepared) // still not quorum

      // Another forged PREPARE, claiming to be key3.
      network.createTransport(key3).send(key1, {
        type: 'prepare', view: 0n, sequence: 1n, digest, from: key3,
        signature: new Uint8Array(32).fill(0x11),
      })
      await network.drainAll()
      expect(p1.consensus.phase).toBe(PBFTPhase.PrePrepared) // still not quorum

      // Genuine PREPARE from key3 — now 3/3, reaches quorum.
      network.createTransport(key3).send(key1, {
        type: 'prepare', view: 0n, sequence: 1n, digest, from: key3,
        signature: await signVote(key3, 'prepare', 0n, 1n, digest),
      })
      await network.drainAll()
      expect(p1.consensus.phase).toBe(PBFTPhase.Prepared)

      p1.consensus.stop()
    })
  })

  describe('view-change quorum', () => {
    it('does not change view on a single duplicated VIEW-CHANGE (dedup by sender)', async () => {
      const p2 = createPeer(key2) // not leader; quorum = 3 of 4
      p2.consensus.start()

      const newView = 1n
      const sequence = 0n
      const vc = await makeViewChange(key3, newView, sequence)

      const makeVc = (): ViewChangeMessage => ({ ...vc })

      // The SAME sender's VIEW-CHANGE delivered 3 times must not fake a 3-of-4 quorum.
      network.createTransport(key3).send(key2, makeVc())
      network.createTransport(key3).send(key2, makeVc())
      network.createTransport(key3).send(key2, makeVc())
      await network.drainAll()

      expect(p2.consensus.currentView).toBe(0n)

      p2.consensus.stop()
    })

    it('changes view once a genuine quorum of distinct VIEW-CHANGE senders is reached', async () => {
      const p2 = createPeer(key2)
      const viewChanges: bigint[] = []
      p2.consensus.onViewChange((v) => viewChanges.push(v))
      p2.consensus.start()

      const newView = 1n
      const sequence = 0n

      for (const key of [key1, key3, key4]) {
        network.createTransport(key).send(key2, await makeViewChange(key, newView, sequence))
      }
      await network.drainAll()

      expect(p2.consensus.currentView).toBe(1n)
      expect(viewChanges).toContain(1n)

      p2.consensus.stop()
    })
  })

  describe('NEW-VIEW quorum validation', () => {
    it('ignores an unsolicited NEW-VIEW without a real quorum of valid VIEW-CHANGE messages', async () => {
      const p2 = createPeer(key2)
      p2.consensus.start()

      const newView = 1n
      const sequence = 0n
      const vc = await makeViewChange(key1, newView, sequence)

      // Only one distinct valid backer (need 3) — repeating it doesn't help.
      const badNewView: NewViewMessage = {
        type: 'new-view',
        view: newView,
        viewChanges: [{ ...vc }, { ...vc }],
      }
      network.createTransport(key3).send(key2, badNewView)
      await network.drainAll()

      expect(p2.consensus.currentView).toBe(0n)

      p2.consensus.stop()
    })

    it('ignores a NEW-VIEW whose VIEW-CHANGE entries have forged signatures', async () => {
      const p2 = createPeer(key2)
      p2.consensus.start()

      const newView = 1n
      const sequence = 0n

      const forgedNewView: NewViewMessage = {
        type: 'new-view',
        view: newView,
        viewChanges: [key1, key3, key4].map((from) => ({
          type: 'view-change' as const,
          newView,
          sequence,
          prepared: null,
          from,
          signature: new Uint8Array(32).fill(0x42), // garbage — doesn't match any of them
        })),
      }
      network.createTransport(key1).send(key2, forgedNewView)
      await network.drainAll()

      expect(p2.consensus.currentView).toBe(0n)

      p2.consensus.stop()
    })

    it('accepts a NEW-VIEW backed by a genuine quorum of VIEW-CHANGE messages', async () => {
      const p2 = createPeer(key2)
      p2.consensus.start()

      const newView = 1n
      const sequence = 0n

      const viewChanges: ViewChangeMessage[] = []
      for (const key of [key1, key3, key4]) {
        viewChanges.push(await makeViewChange(key, newView, sequence))
      }
      const goodNewView: NewViewMessage = { type: 'new-view', view: newView, viewChanges }
      network.createTransport(key1).send(key2, goodNewView)
      await network.drainAll()

      expect(p2.consensus.currentView).toBe(1n)

      p2.consensus.stop()
    })
  })

  /**
   * Issue #53: after a partition heals, validators can end up split across
   * two views with no way to converge — a straggler that never itself
   * collected a quorum of VIEW-CHANGE messages had no path to learn a
   * quorum had formed elsewhere, because (a) nothing ever produced a
   * NEW-VIEW message and (b) a peer that had already moved on silently
   * dropped the straggler's (now-stale) VIEW-CHANGE instead of replying
   * with proof of where it actually is.
   */
  describe('split-view convergence (raijin#53)', () => {
    it('a peer that received no VIEW-CHANGE gossip of its own still converges once the completing peers broadcast NEW-VIEW', async () => {
      const p1 = createPeer(key1)
      const p2 = createPeer(key2)
      const p3 = createPeer(key3)
      // Stands in for a peer that was on the far side of a (now-healed)
      // partition: never sent a VIEW-CHANGE of its own, and never receives
      // one directly from the mesh below -- only a NEW-VIEW broadcast can
      // reach it.
      const p4 = createPeer(key4)

      p1.consensus.start()
      p2.consensus.start()
      p3.consensus.start()
      p4.consensus.start()

      const newView = 1n
      const sequence = 0n

      // key1/key2/key3 form a genuine quorum of 3 (of 4) purely among
      // themselves, exactly as if key4 had never been reachable.
      for (const target of [key1, key2, key3]) {
        for (const sender of [key1, key2, key3]) {
          network.createTransport(sender).send(target, await makeViewChange(sender, newView, sequence))
        }
      }
      await network.drainAll()

      expect(p1.consensus.currentView).toBe(1n)
      expect(p2.consensus.currentView).toBe(1n)
      expect(p3.consensus.currentView).toBe(1n)
      // Before the fix, key4 would be stuck at view 0 forever: it has no
      // VIEW-CHANGE messages of its own to reach quorum with. Completing
      // the view change now broadcasts NEW-VIEW, which reaches key4 over
      // the same network connection like any other message.
      expect(p4.consensus.currentView).toBe(1n)

      p1.consensus.stop()
      p2.consensus.stop()
      p3.consensus.stop()
      p4.consensus.stop()
    })

    it('a straggler probing with a stale VIEW-CHANGE gets a direct reply instead of being silently ignored', async () => {
      const p1 = createPeer(key1)
      const p2 = createPeer(key2)
      const p3 = createPeer(key3)
      p1.consensus.start()
      p2.consensus.start()
      p3.consensus.start()

      const newView = 1n
      const sequence = 0n

      for (const target of [key1, key2, key3]) {
        for (const sender of [key1, key2, key3]) {
          network.createTransport(sender).send(target, await makeViewChange(sender, newView, sequence))
        }
      }
      await network.drainAll()
      expect(p1.consensus.currentView).toBe(1n)

      // key4 only starts (and connects) after the quorum above already
      // formed and its NEW-VIEW broadcast already drained away -- it
      // missed that broadcast entirely, mirroring a peer that reconnects
      // late. Its own retry (`#armViewChangeRetry`, raijin#48) re-sends a
      // VIEW-CHANGE(1) -- a view every one of key1/key2/key3 has already
      // passed. Before this fix that request was just dropped; now it gets
      // answered directly.
      const p4 = createPeer(key4)
      p4.consensus.start()
      network.createTransport(key4).send(key1, await makeViewChange(key4, newView, sequence))
      await network.drainAll()

      expect(p4.consensus.currentView).toBe(1n)

      p1.consensus.stop()
      p2.consensus.stop()
      p3.consensus.stop()
      p4.consensus.stop()
    })

    it('a peer that adopted a view via NEW-VIEW (not a live quorum) can still prove that view to a later straggler', async () => {
      const p2 = createPeer(key2)
      p2.consensus.start()

      const newView = 1n
      const sequence = 0n

      // p2 catches up purely via an unsolicited-but-quorum-backed NEW-VIEW
      // -- it never itself collected the VIEW-CHANGE messages live (the
      // exact path a peer converging via the broadcast in the first test
      // above, or a reconnecting straggler, takes).
      const viewChanges: ViewChangeMessage[] = []
      for (const key of [key1, key3, key4]) {
        viewChanges.push(await makeViewChange(key, newView, sequence))
      }
      network.createTransport(key1).send(key2, { type: 'new-view', view: newView, viewChanges })
      await network.drainAll()
      expect(p2.consensus.currentView).toBe(1n)

      // key3 (a bare signing key here, standing in for a peer that hasn't
      // caught up) probes p2 with a now-stale VIEW-CHANGE(1). Before
      // `#handleNewView` seeded `#viewChanges` on adopting a view this way
      // (raijin#53), p2's own justification would have been left empty --
      // leaving it with nothing to reply with even though the reply path
      // itself (previous test) was wired up correctly.
      const received: NewViewMessage[] = []
      network.createTransport(key3).onMessage((_from, msg) => received.push(msg as NewViewMessage))
      network.createTransport(key3).send(key2, await makeViewChange(key3, newView, sequence))
      await network.drainAll()

      expect(received).toHaveLength(1)
      expect(received[0]?.type).toBe('new-view')
      expect(received[0]?.view).toBe(1n)
      expect(received[0]?.viewChanges).toHaveLength(3)

      p2.consensus.stop()
    })
  })

  describe('view-change prepared-certificate mitigation', () => {
    it('rejects a conflicting re-proposal of a height the view-change quorum prepared, but accepts the same block again', async () => {
      // 4 validators, quorum = 3. p1 = key1 is leader for view 0.
      const p1 = createPeer(key1)
      p1.consensus.start()

      const blockA = makeBlock(1n, key1)
      const digestA = await computeDigest(blockA)
      await p1.consensus.propose(blockA) // p1 self-prepares (1/3)

      // Reach PREPARE quorum on blockA (view 0, sequence 1) — p1 is now Prepared
      // and has recorded a prepared certificate for sequence 1.
      network.createTransport(key2).send(key1, {
        type: 'prepare', view: 0n, sequence: 1n, digest: digestA, from: key2,
        signature: await signVote(key2, 'prepare', 0n, 1n, digestA),
      })
      network.createTransport(key3).send(key1, {
        type: 'prepare', view: 0n, sequence: 1n, digest: digestA, from: key3,
        signature: await signVote(key3, 'prepare', 0n, 1n, digestA),
      })
      await network.drainAll()
      expect(p1.consensus.phase).toBe(PBFTPhase.Prepared)

      // Force a view change to view 1 via a genuine VIEW-CHANGE quorum
      // (key2, key3, key4 — distinct senders) BEFORE a COMMIT quorum is
      // reached, so blockA is prepared but never committed. key3 prepared it
      // and says so.
      const newView = 1n
      const certificate = await makeCertificate({
        chainId: TEST_CHAIN_ID, validators, signers: [key1, key2, key3], view: 0n, sequence: 1n, block: blockA,
      })
      for (const key of [key2, key3, key4]) {
        network.createTransport(key).send(key1, await makeViewChange(key, newView, 1n, key === key3 ? certificate : null))
      }
      await network.drainAll()

      expect(p1.consensus.currentView).toBe(1n)
      expect(p1.consensus.phase).toBe(PBFTPhase.Idle) // view change wiped in-flight phase/prepares/commits

      // The new leader for view 1 is key2 (round-robin). It proposes a
      // DIFFERENT block at the same height — this must be rejected, whatever
      // sequence it uses, since blockA may already be finalized somewhere.
      const blockB = { ...blockA, header: { ...blockA.header, proposer: key3 } }
      const digestB = await computeDigest(blockB)
      const conflictingPrePrepare: PrePrepareMessage =
        await makePrePrepare(key2, 1n, 1n, blockB, digestB)
      network.createTransport(key2).send(key1, conflictingPrePrepare)
      network.createTransport(key2).send(key1, await makePrePrepare(key2, 1n, 2n, blockB, digestB))
      await network.drainAll()

      expect(p1.consensus.phase).toBe(PBFTPhase.Idle) // rejected — did not move to pre-prepared

      // But re-proposing the SAME block (same digest) at the new view must
      // still be accepted — the guard only blocks conflicting proposals.
      const samePrePrepare: PrePrepareMessage =
        await makePrePrepare(key2, 1n, 1n, blockA, digestA)
      network.createTransport(key2).send(key1, samePrePrepare)
      await network.drainAll()

      expect(p1.consensus.phase).toBe(PBFTPhase.PrePrepared)

      p1.consensus.stop()
    })
  })

  describe('a validator that asked to leave a view (raijin#68)', () => {
    it('stops voting in it, and takes part again in the next one', async () => {
      const p3 = createPeer(key3)
      const sent: string[] = []
      network.createTransport(key1).onMessage((_from, msg) => { sent.push(msg.type) })
      p3.consensus.start()

      p3.timer.advance(500)
      await vi.waitFor(async () => {
        await network.drainAll()
        expect(sent).toEqual(['view-change'])
      })

      // The proposal and a full set of votes turn up late. Preparing the block
      // now would contradict the VIEW-CHANGE, which said nothing about it.
      const block = makeBlock(1n, key1)
      const digest = await computeDigest(block)
      network.createTransport(key1).send(key3, await makePrePrepare(key1, 0n, 1n, block, digest))
      for (const type of ['prepare', 'commit'] as const) {
        for (const from of [key1, key2, key4]) {
          network.createTransport(from).send(key3, {
            type, view: 0n, sequence: 1n, digest, from, signature: await signVote(from, type, 0n, 1n, digest),
          })
        }
      }
      // (`createTransport` alone does not register a receiver, so `sent` still
      // sees everything p3 says.)
      await network.drainAll()
      expect(p3.consensus.phase).toBe(PBFTPhase.Idle)
      expect(p3.consensus.exportSyncState().prepared).toBeNull()
      expect(sent).toEqual(['view-change'])

      for (const key of [key1, key2]) network.createTransport(key).send(key3, await makeViewChange(key, 1n, 0n))
      await network.drainAll()
      expect(p3.consensus.currentView).toBe(1n)
      network.createTransport(key2).send(key3, await makePrePrepare(key2, 1n, 1n, block, digest))
      await network.drainAll()
      expect(p3.consensus.phase).toBe(PBFTPhase.PrePrepared)

      p3.consensus.stop()
    })

    it('does not propose in it either', async () => {
      const p1 = createPeer(key1)
      p1.consensus.start()
      p1.timer.advance(500)
      await expect(p1.consensus.propose(makeBlock(1n, key1))).rejects.toThrow(/leaving the view/)
      p1.consensus.stop()
    })
  })

  it('refuses to propose a block whose txRoot does not match its transactions', async () => {
    const p1 = createPeer(key1)
    const block = makeBlock(1n, key1)
    block.header.txRoot = new Uint8Array(32)
    await expect(p1.consensus.propose(block)).rejects.toThrow(/txRoot/)
    expect(p1.consensus.phase).toBe(PBFTPhase.Idle)
  })

  // A PREPARE is broadcast to every peer. If it signs the same bytes a COMMIT
  // signs, then every peer holds a valid COMMIT from every prepared validator,
  // and the commit phase proves nothing. See issue #17.
  describe('vote signatures are bound to their chain and validator set', () => {
    // A vote that carries neither is only ever "some block at view v,
    // sequence s" — it counts on any chain that happens to share a validator,
    // and it keeps counting after that validator has been removed from the
    // set. See issue #25.
    it('does not count a PREPARE signed for a different chain', async () => {
      const p1 = createPeer(key1) // leader; quorum = 3 of 4
      p1.consensus.start()

      let finalized = 0
      p1.consensus.onBlockFinalized(() => finalized++)

      const block = makeBlock(1n, key1)
      const digest = await computeDigest(block)
      await p1.consensus.propose(block)

      // Two PREPAREs that are perfectly valid — on chain 2. Everything else
      // about them matches: real keys, real signatures, right view, right
      // sequence, right digest.
      for (const key of [key2, key3]) {
        network.createTransport(key).send(key1, {
          type: 'prepare' as const, view: 0n, sequence: 1n, digest, from: key,
          signature: await signVote(key, 'prepare', 0n, 1n, digest, { chainId: 2n }),
        })
      }
      await network.drainAll()

      // Quorum needs 3 and the leader's own vote is 1: these two must not
      // have been counted, or the phase would have advanced.
      expect(p1.consensus.phase).toBe(PBFTPhase.PrePrepared)
      expect(finalized).toBe(0)

      // The same two votes, signed for the right chain, do reach quorum —
      // so the rejection above was the chain binding and not some unrelated
      // reason the messages were dropped.
      for (const key of [key2, key3]) {
        network.createTransport(key).send(key1, {
          type: 'prepare' as const, view: 0n, sequence: 1n, digest, from: key,
          signature: await signVote(key, 'prepare', 0n, 1n, digest),
        })
      }
      await network.drainAll()
      expect(p1.consensus.phase).not.toBe(PBFTPhase.PrePrepared)

      p1.consensus.stop()
    })

    it('does not count a PREPARE signed under a different validator set', async () => {
      const p1 = createPeer(key1)
      p1.consensus.start()

      const block = makeBlock(1n, key1)
      const digest = await computeDigest(block)
      await p1.consensus.propose(block)

      // The epoch of a set that key4 has been removed from. A validator
      // voting under that set is not voting under this one.
      const shrunk = new ValidatorSet([key1, key2, key3])
      const otherEpoch = await shrunk.epoch()
      expect(otherEpoch).not.toEqual(await validators.epoch())

      for (const key of [key2, key3]) {
        network.createTransport(key).send(key1, {
          type: 'prepare' as const, view: 0n, sequence: 1n, digest, from: key,
          signature: await signVote(key, 'prepare', 0n, 1n, digest, { epoch: otherEpoch }),
        })
      }
      await network.drainAll()

      expect(p1.consensus.phase).toBe(PBFTPhase.PrePrepared)

      p1.consensus.stop()
    })

    it('refuses to build a consensus engine with no chainId', () => {
      // Required at the type level; this is the JS caller the types miss.
      // A default would be an id every deployment that forgot one shares.
      const config = {
        identity: key1,
        validators,
        transport: network.createTransport(key1),
        timer: new MockTimer(),
        stateMachine: new StateMachine(new InMemoryStateStore(), mockVerifier),
        sign: mockSign(key1),
        verify: mockVerifier,
      }
      expect(() => new PBFTConsensus(config as unknown as ConstructorParameters<typeof PBFTConsensus>[0]))
        .toThrow(/chainId is required/)
    })
  })

  describe('vote signatures are bound to their phase, view and sequence', () => {
    it('does not accept a PREPARE signature replayed as that validator COMMIT', async () => {
      const p1 = createPeer(key1) // leader; quorum = 3 of 4
      p1.consensus.start()

      let finalized = 0
      p1.consensus.onBlockFinalized(() => finalized++)

      const block = makeBlock(1n, key1)
      const digest = await computeDigest(block)
      await p1.consensus.propose(block)

      // Two honest PREPAREs — and nothing else from key2/key3.
      const honestPrepares = []
      for (const key of [key2, key3]) {
        const msg = {
          type: 'prepare' as const, view: 0n, sequence: 1n, digest, from: key,
          signature: await signVote(key, 'prepare', 0n, 1n, digest),
        }
        honestPrepares.push(msg)
        network.createTransport(key).send(key1, msg)
      }
      await network.drainAll()
      expect(p1.consensus.phase).toBe(PBFTPhase.Prepared)

      // Replay each PREPARE, byte for byte, as that validator's COMMIT.
      for (const prepare of honestPrepares) {
        network.createTransport(prepare.from).send(key1, {
          type: 'commit', view: 0n, sequence: 1n, digest, from: prepare.from,
          signature: prepare.signature,
        })
      }
      await network.drainAll()

      expect(finalized).toBe(0)
      expect(p1.consensus.phase).toBe(PBFTPhase.Prepared)

      p1.consensus.stop()
    })

    it('does not accept a PREPARE signature rewritten into another view or sequence', async () => {
      const p1 = createPeer(key1)
      p1.consensus.start()

      const block = makeBlock(1n, key1)
      const digest = await computeDigest(block)
      await p1.consensus.propose(block)
      expect(p1.consensus.phase).toBe(PBFTPhase.PrePrepared)

      // One honest PREPARE: 2 of the quorum of 3.
      network.createTransport(key3).send(key1, {
        type: 'prepare', view: 0n, sequence: 1n, digest, from: key3,
        signature: await signVote(key3, 'prepare', 0n, 1n, digest),
      })
      await network.drainAll()
      expect(p1.consensus.phase).toBe(PBFTPhase.PrePrepared)

      // key2's signature was made for (view 9, sequence 7) and is re-sent with
      // the header fields rewritten to the round p1 is actually in. If the
      // signed payload did not cover view and sequence this would be the third
      // vote and would carry the round to Prepared.
      network.createTransport(key2).send(key1, {
        type: 'prepare', view: 0n, sequence: 1n, digest, from: key2,
        signature: await signVote(key2, 'prepare', 9n, 7n, digest),
      })
      await network.drainAll()
      expect(p1.consensus.phase).toBe(PBFTPhase.PrePrepared)

      // The same validator's correctly-scoped vote does reach quorum.
      network.createTransport(key2).send(key1, {
        type: 'prepare', view: 0n, sequence: 1n, digest, from: key2,
        signature: await signVote(key2, 'prepare', 0n, 1n, digest),
      })
      await network.drainAll()
      expect(p1.consensus.phase).toBe(PBFTPhase.Prepared)

      p1.consensus.stop()
    })

    it('does not accept an unsigned or wrongly-signed PRE-PREPARE from the leader address', async () => {
      const p2 = createPeer(key2) // key1 is leader for view 0
      p2.consensus.start()

      const block = makeBlock(1n, key1)
      const digest = await computeDigest(block)

      // Right sender, signature made by somebody else.
      network.createTransport(key1).send(key2, {
        type: 'pre-prepare', view: 0n, sequence: 1n, block, digest, from: key1, viewChanges: [],
        signature: await signVote(key3, 'pre-prepare', 0n, 1n, digest),
      })
      await network.drainAll()
      expect(p2.consensus.phase).toBe(PBFTPhase.Idle)

      // Right sender, garbage signature.
      network.createTransport(key1).send(key2, {
        type: 'pre-prepare', view: 0n, sequence: 1n, block, digest, from: key1, viewChanges: [],
        signature: new Uint8Array(32).fill(0xcd),
      })
      await network.drainAll()
      expect(p2.consensus.phase).toBe(PBFTPhase.Idle)

      // Properly signed by the leader — accepted.
      network.createTransport(key1).send(key2, await makePrePrepare(key1, 0n, 1n, block, digest))
      await network.drainAll()
      expect(p2.consensus.phase).toBe(PBFTPhase.PrePrepared)

      p2.consensus.stop()
    })
  })

  // VIEW-CHANGE signatures cover (newView, sequence) and nothing time-bound, so
  // a recorded quorum stays valid forever. Only a monotonic check stops it.
  // See issue #18.
  describe('view changes only move forward', () => {
    it('ignores a replayed VIEW-CHANGE quorum for a view already passed', async () => {
      const p2 = createPeer(key2)
      p2.consensus.start()

      const recorded: ViewChangeMessage[] = []
      for (const key of [key1, key3, key4]) {
        recorded.push(await makeViewChange(key, 2n, 0n))
      }
      for (const vc of recorded) network.createTransport(vc.from).send(key2, vc)
      await network.drainAll()
      expect(p2.consensus.currentView).toBe(2n)

      // Move on to view 5.
      for (const key of [key1, key3, key4]) {
        network.createTransport(key).send(key2, await makeViewChange(key, 5n, 0n))
      }
      await network.drainAll()
      expect(p2.consensus.currentView).toBe(5n)

      // Replay the recorded view-2 quorum. Signatures are still valid.
      for (const vc of recorded) network.createTransport(vc.from).send(key2, { ...vc })
      await network.drainAll()
      expect(p2.consensus.currentView).toBe(5n)

      p2.consensus.stop()
    })

    it('ignores a NEW-VIEW carrying a genuine quorum for a view already passed', async () => {
      const p2 = createPeer(key2)
      p2.consensus.start()

      for (const key of [key1, key3, key4]) {
        network.createTransport(key).send(key2, await makeViewChange(key, 4n, 0n))
      }
      await network.drainAll()
      expect(p2.consensus.currentView).toBe(4n)

      const stale: NewViewMessage = {
        type: 'new-view',
        view: 1n,
        viewChanges: await Promise.all([key1, key3, key4].map(k => makeViewChange(k, 1n, 0n))),
      }
      network.createTransport(key1).send(key2, stale)
      await network.drainAll()

      expect(p2.consensus.currentView).toBe(4n)

      p2.consensus.stop()
    })
  })

  // `#onCommitted`'s number/parent-hash guard, independent of the
  // early-PRE-PREPARE buffering fix above (issue #47): even if a block
  // reaches quorum, `applyBlock` must not run unless it's the immediate
  // successor of what this node last finalized, on the right parent.
  describe('applyBlock guard: block number and parent-hash linkage (issue #47)', () => {
    /**
     * A single-validator cluster (quorum = 1) isolates this check from the
     * ordering fix: with one validator, quorum is reached from its own vote
     * alone, so `propose()` resolves only once the entire round --
     * including `applyBlock` -- has actually run, making the guard directly
     * observable as a rejection from `propose()` itself.
     */
    function createSoloPeer(key: Uint8Array): { consensus: PBFTConsensus } {
      const soloNetwork = new DeterministicNetwork()
      const soloValidators = new ValidatorSet([key])
      const store = new InMemoryStateStore()
      const sm = new StateMachine(store, mockVerifier)
      const timer = new MockTimer()
      const transport = soloNetwork.createTransport(key)
      const consensus = new PBFTConsensus({
        identity: key,
        chainId: TEST_CHAIN_ID,
        validators: soloValidators,
        transport,
        timer,
        stateMachine: sm,
        sign: mockSign(key),
        verify: mockVerifier,
        blockTime: 100,
        viewTimeout: 500,
      })
      return { consensus }
    }

    it('refuses to apply a block whose number is not lastFinalized + 1', async () => {
      const { consensus } = createSoloPeer(key1)
      consensus.start()

      const finalized: Block[] = []
      consensus.onBlockFinalized((block) => finalized.push(block))

      await consensus.propose(makeBlock(1n, key1))
      expect(finalized).toHaveLength(1)

      // Correct parent, but the wrong number (should be 2n) -- a leader
      // that skipped a sequence, or one whose own bookkeeping diverged from
      // reality. The consensus round itself has no opinion on block
      // numbering (quorum=1 lets it reach commit either way); only the
      // guard in `#onCommitted` catches it, right before `applyBlock`.
      const badBlock = makeBlock(5n, key1)
      badBlock.header.parentHash = await blockHash(finalized[0])

      await expect(consensus.propose(badBlock)).rejects.toThrow(/refusing to apply block 5/)
      // And it never got applied: still exactly one finalized block.
      expect(finalized).toHaveLength(1)

      consensus.stop()
    })

    it('refuses to apply a block whose parentHash does not match the chain tip', async () => {
      const { consensus } = createSoloPeer(key2)
      consensus.start()

      const finalized: Block[] = []
      consensus.onBlockFinalized((block) => finalized.push(block))

      await consensus.propose(makeBlock(1n, key2))
      expect(finalized).toHaveLength(1)

      // Correct number, but a fabricated parent hash -- e.g. a block built
      // against the wrong fork, or a bug in whatever computed it.
      const badBlock = makeBlock(2n, key2)
      badBlock.header.parentHash = new Uint8Array(32).fill(0xee)

      await expect(consensus.propose(badBlock)).rejects.toThrow(/parentHash does not match/)
      expect(finalized).toHaveLength(1)

      consensus.stop()
    })

    it('accepts a correctly-numbered, correctly-linked next block', async () => {
      const { consensus } = createSoloPeer(key3)
      consensus.start()

      const finalized: Block[] = []
      consensus.onBlockFinalized((block) => finalized.push(block))

      await consensus.propose(makeBlock(1n, key3))
      const parentHash = await blockHash(finalized[0])

      const nextBlock = makeBlock(2n, key3)
      nextBlock.header.parentHash = parentHash
      await consensus.propose(nextBlock)

      expect(finalized).toHaveLength(2)
      expect(finalized[1].header.number).toBe(2n)

      consensus.stop()
    })
  })

  /**
   * Issue #50: the applyBlock guard above (issue #47) only runs at APPLY
   * time -- after a proposal has already gone through PRE-PREPARE, PREPARE
   * and COMMIT. That is too late: every honest peer PREPAREs and COMMITs a
   * stale proposal before anyone refuses to *apply* it, and by then the
   * block is a validly "prepared" certificate that survives into the next
   * view (see `#doViewChange`'s carry-over, and the `describe` block below).
   * These tests move the same number/parentHash check to PRE-PREPARE
   * acceptance time, so a stale proposal is rejected before a single
   * PREPARE is ever sent for it.
   */
  describe('PRE-PREPARE-time head validation (issue #50)', () => {
    it('rejects a PRE-PREPARE whose block number is not lastFinalized + 1, before sending a PREPARE for it', async () => {
      const p2 = createPeer(key2) // not leader for view 0 (key1 is)
      p2.consensus.start()

      // A stale/lagging leader's proposal: correct (genesis) parent, but a
      // block number that isn't the next one. Before raijin#50, nothing
      // checked the block's own header until `#onCommitted` -- this node
      // would have PREPAREd it.
      const staleBlock = makeBlock(5n, key1)
      const staleDigest = await computeDigest(staleBlock)
      network.createTransport(key1).send(key2, await makePrePrepare(key1, 0n, 1n, staleBlock, staleDigest))
      await network.drainAll()

      expect(p2.consensus.phase).toBe(PBFTPhase.Idle) // never even reached PrePrepared

      p2.consensus.stop()
    })

    it('rejects a PRE-PREPARE whose parentHash does not match this node\'s chain tip', async () => {
      const p3 = createPeer(key3)
      p3.consensus.start()

      // Correct number (1 = lastFinalized(0) + 1), but a fabricated parent.
      const staleBlock = makeBlock(1n, key1)
      staleBlock.header.parentHash = new Uint8Array(32).fill(0xee)
      const staleDigest = await computeDigest(staleBlock)
      network.createTransport(key1).send(key3, await makePrePrepare(key1, 0n, 1n, staleBlock, staleDigest))
      await network.drainAll()

      expect(p3.consensus.phase).toBe(PBFTPhase.Idle)

      p3.consensus.stop()
    })

    it('still accepts a correctly-numbered, correctly-linked PRE-PREPARE', async () => {
      const p4 = createPeer(key4)
      p4.consensus.start()

      const block = makeBlock(1n, key1)
      const digest = await computeDigest(block)
      network.createTransport(key1).send(key4, await makePrePrepare(key1, 0n, 1n, block, digest))
      await network.drainAll()

      expect(p4.consensus.phase).toBe(PBFTPhase.PrePrepared)

      p4.consensus.stop()
    })
  })

  /**
   * Issue #50's actual repro: a lagging leader's stale proposal doesn't just
   * get rejected once -- without the PRE-PREPARE-time check, it gets
   * PREPAREd and COMMITted by every honest node, refused only at apply time,
   * which triggers a view change; the NEW leader then automatically carries
   * the very same (now "prepared") stale block forward (`#doViewChange`'s
   * carry-over) and the cycle repeats forever, once per view -- a permanent
   * halt, reproduced 3 of 3 times in the issue.
   */
  describe('lagging-leader permanent halt (issue #50)', () => {
    it('a stale re-proposal from a lagging leader does not permanently halt the cluster via view-change carry-over', async () => {
      // 4 validators, quorum = 3. key1 leader for view 0, key2 for view 1,
      // key3 for view 2 (round-robin over [key1, key2, key3, key4]).
      const p1 = createPeer(key1)
      const p2 = createPeer(key2)
      const p3 = createPeer(key3)
      const p4 = createPeer(key4)
      const peers = { p1, p2, p3, p4 }

      const finalized: Record<'p1' | 'p2' | 'p3' | 'p4', Block[]> = { p1: [], p2: [], p3: [], p4: [] }
      for (const [id, p] of Object.entries(peers) as ['p1' | 'p2' | 'p3' | 'p4', typeof p1][]) {
        p.consensus.onBlockFinalized((block) => finalized[id].push(block))
      }
      for (const p of Object.values(peers)) p.consensus.start()

      // Block 1, normally.
      const block1 = makeBlock(1n, key1)
      await p1.consensus.propose(block1)
      await network.drainAll()
      for (const id of ['p1', 'p2', 'p3', 'p4'] as const) {
        expect(finalized[id], id).toHaveLength(1)
      }

      // Force a view change to view 1 (key2's turn) via a genuine
      // VIEW-CHANGE quorum, delivered to every peer -- the ordinary trigger
      // for a view change (the prior leader went quiet), without needing a
      // live timer.
      for (const target of [key1, key2, key3, key4]) {
        for (const key of [key1, key3, key4]) { // 3 distinct senders = quorum
          network.createTransport(key).send(target, await makeViewChange(key, 1n, 1n))
        }
      }
      await network.drainAll()
      for (const p of Object.values(peers)) expect(p.consensus.currentView).toBe(1n)

      // key2, now the view-1 leader, is the lagging leader: it (or whatever
      // sent on its behalf, correctly signed either way) proposes sequence 2
      // numbered 1 again -- already at-or-behind every peer's actual chain
      // tip. Before raijin#50, nothing caught this until `#onCommitted`, by
      // which point every honest peer would already have PREPAREd (and
      // recorded a prepared certificate for) this exact stale block.
      const staleBlock = makeBlock(1n, key2)
      const staleDigest = await computeDigest(staleBlock)
      for (const target of [key1, key3, key4]) {
        network.createTransport(key2).send(target, await makePrePrepare(key2, 1n, 2n, staleBlock, staleDigest))
      }
      await network.drainAll()

      // The fix's first half: nobody even PREPAREs it, so nobody ever
      // reaches Prepared (let alone Committed) for it.
      for (const id of ['p1', 'p3', 'p4'] as const) {
        expect(peers[id].consensus.phase, id).toBe(PBFTPhase.Idle)
      }

      // The view-1 timeout fires with nothing pending; force the next view
      // change (view 2, key3's turn) the same way as above.
      for (const target of [key1, key2, key3, key4]) {
        for (const key of [key1, key3, key4]) {
          network.createTransport(key).send(target, await makeViewChange(key, 2n, 2n))
        }
      }
      await network.drainAll()
      for (const p of Object.values(peers)) expect(p.consensus.currentView).toBe(2n)

      // The fix's second half: key3 (now leader) must NOT have carried the
      // stale block forward as a "prepared" re-proposal -- if it had (the
      // pre-#50 behaviour, or if only the PRE-PREPARE-time check existed but
      // the carry-over guard did not), it would immediately broadcast the
      // exact same stale PRE-PREPARE again, and the cycle above would
      // repeat forever, once per view, exactly as the issue's 3-of-3 repro
      // describes.
      for (const id of ['p1', 'p2', 'p4'] as const) {
        expect(peers[id].consensus.phase, id).toBe(PBFTPhase.Idle)
      }

      // The cluster is NOT permanently halted: key3 proposes a correctly
      // numbered block 2 and every peer finalizes it.
      const block2 = makeBlock(2n, key3)
      block2.header.parentHash = await blockHash(finalized.p3[0])
      await p3.consensus.propose(block2)
      await network.drainAll()

      for (const id of ['p1', 'p2', 'p3', 'p4'] as const) {
        expect(finalized[id], id).toHaveLength(2)
        expect(finalized[id][1].header.number).toBe(2n)
      }

      for (const p of Object.values(peers)) p.consensus.stop()
    })
  })

  /**
   * Issue #50's second half in isolation: even a block that was validly
   * prepared at the time (so the PRE-PREPARE-time check above didn't and
   * shouldn't have blocked it) can become stale later -- e.g. this node
   * catches up past that sequence out of band via a real state sync
   * (`ValidatorNode.importSyncState` calls `seedFinalized` for exactly this,
   * see raijin#47/#51) -- without anything clearing the now-obsolete
   * `#preparedCert`/`#preparedBlock` entry. `#doViewChange`'s carry-over
   * must re-check staleness itself at carry-over time, not just trust that
   * a block already reaching a prepared certificate is still current.
   */
  describe('view-change carry-over drops an already-stale prepared block (issue #50)', () => {
    it('does not re-propose a prepared block whose number is at-or-behind the finalized head', async () => {
      // key1 is leader for view 0.
      const p1 = createPeer(key1)
      p1.consensus.start()

      const blockA = makeBlock(1n, key1)
      const digestA = await computeDigest(blockA)
      await p1.consensus.propose(blockA) // p1 self-PREPAREs (1 of 3)

      // Reach PREPARE quorum on blockA (view 0, sequence 1) -- p1 is now
      // Prepared and holds a prepared certificate + block for sequence 1 --
      // but never reaches a COMMIT quorum, so it's never actually applied.
      network.createTransport(key3).send(key1, {
        type: 'prepare', view: 0n, sequence: 1n, digest: digestA, from: key3,
        signature: await signVote(key3, 'prepare', 0n, 1n, digestA),
      })
      network.createTransport(key4).send(key1, {
        type: 'prepare', view: 0n, sequence: 1n, digest: digestA, from: key4,
        signature: await signVote(key4, 'prepare', 0n, 1n, digestA),
      })
      await network.drainAll()
      expect(p1.consensus.phase).toBe(PBFTPhase.Prepared)

      // Meanwhile, out of band, p1 learns (e.g. via a real state sync) that
      // block 1 -- the very sequence it still holds a prepared certificate
      // for -- is already finalized. Nothing else touches
      // `#preparedCert`/`#preparedBlock` here; only `#onCommitted` and
      // `#doViewChange` do, and neither has run.
      await p1.consensus.seedFinalized(blockA)

      // Force a view change to view 4 -- still key1's turn
      // (4 % 4 === 0) -- via a genuine VIEW-CHANGE quorum, so p1 becomes
      // leader again with a now-stale prepared certificate for sequence 1
      // still sitting in `#preparedCert`/`#preparedBlock`.
      for (const key of [key2, key3, key4]) {
        network.createTransport(key).send(key1, await makeViewChange(key, 4n, 1n))
      }
      await network.drainAll()

      expect(p1.consensus.currentView).toBe(4n)
      expect(p1.consensus.isLeader).toBe(true)

      // Before raijin#50's carry-over guard, becoming leader here would
      // automatically `#reProposeCarried` the stale blockA (number 1,
      // already at-or-behind the head this node itself now knows about) --
      // which would set phase to PrePrepared. It must not.
      expect(p1.consensus.phase).toBe(PBFTPhase.Idle)

      p1.consensus.stop()
    })
  })
})
