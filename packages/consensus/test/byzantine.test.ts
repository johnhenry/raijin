/**
 * Byzantine faults — a validator that lies, not one that stops.
 *
 * Every other fault test in this repo (and in the test harness) models a
 * crash: the node goes away and says nothing more. That is the easy half of
 * the fault model, and it is not the half raijin exists for. A Byzantine
 * validator keeps talking. It holds a real key, so every message it emits is
 * correctly signed and correctly formed — authentication is not what stops
 * it. Quorum intersection and the three-phase commit are what stop it, and
 * those are what these tests actually exercise.
 *
 * The peers here are real `PBFTConsensus` instances. Only the attacker is
 * synthetic (`ByzantinePeer` — a transport plus a key, see helpers.ts), which
 * is exactly the shape of the real threat: an honest implementation cannot be
 * made to equivocate, so the attacker must not be one.
 */

import { describe, it, expect, beforeEach } from 'vitest'

import { StateMachine, InMemoryStateStore, toHex, TransactionType, type Block } from '@johnhenry/raijin-core'
import { PBFTConsensus, ValidatorSet, PBFTPhase } from '../src/index.js'
import type { PreparedCertificate } from '../src/types.js'
import {
  DeterministicNetwork,
  MockTimer,
  ByzantinePeer,
  mockVerifier,
  mockSign,
  makeTestKey,
  makeCertificate,
  EMPTY_TX_ROOT,
} from './helpers.js'

const BASE_TIME = 1_700_000_000_000

/**
 * A minimal valid block, made distinguishable by `tag`.
 *
 * `tag` lands in `timestamp`, which (a) is part of the header and so changes
 * the consensus digest, and (b) is never rewritten by execution — unlike
 * `stateRoot`/`receiptRoot`, which `#onCommitted` overwrites after applying
 * the block. So `timestamp` is what a test can use to ask "*which* block did
 * this peer finalize?" after the fact. (Not `txRoot`: that has to match the
 * block's transactions or nobody accepts it.)
 */
function makeBlock(number: bigint, proposer: Uint8Array, tag: number): Block {
  return {
    header: {
      number,
      parentHash: new Uint8Array(32),
      stateRoot: new Uint8Array(32),
      txRoot: EMPTY_TX_ROOT,
      receiptRoot: new Uint8Array(32),
      timestamp: BASE_TIME + tag,
      proposer,
    },
    transactions: [],
    signatures: [],
  }
}

/**
 * The chain these tests vote in. Vote signatures cover it (see `voteDigest`),
 * so a liar has to name the same chain as the peers it is lying to — being on
 * the wrong chain is not an attack, it is just an invalid signature.
 */
const CHAIN_ID = 1n

/** The scope every `ByzantinePeer` here signs under: same chain, same set. */
function byzOpts(validators: ValidatorSet) {
  return { chainId: CHAIN_ID, validators }
}

/** Which block a finalized header came from — see `makeBlock`. */
function blockTag(block: Block): number {
  return block.header.timestamp - BASE_TIME
}

describe('Byzantine validators', () => {
  let network: DeterministicNetwork

  beforeEach(() => {
    network = new DeterministicNetwork()
  })

  /**
   * Drain the network to a standstill.
   *
   * PBFT's reactions are fire-and-forget async chains hanging off real
   * `crypto.subtle` calls (hashing, signing), and some of them — the view
   * timer's `#requestViewChange` in particular — are started by a timer
   * firing rather than by a message arriving, so the queue can be empty at
   * the instant a broadcast is imminent. Draining once is not evidence that
   * nothing is coming; alternate drains with macrotask yields.
   */
  async function settle(passes = 8): Promise<void> {
    for (let i = 0; i < passes; i++) {
      await network.drainAll()
      await new Promise((r) => setTimeout(r, 0))
    }
    await network.drainAll()
  }

  /** A real, honest PBFT peer wired to the shared deterministic network. */
  function honestPeer(key: Uint8Array, validators: ValidatorSet) {
    const store = new InMemoryStateStore()
    const sm = new StateMachine(store, mockVerifier)
    const timer = new MockTimer()
    const consensus = new PBFTConsensus({
      identity: key,
      chainId: CHAIN_ID,
      validators,
      transport: network.createTransport(key),
      timer,
      stateMachine: sm,
      sign: mockSign(key),
      verify: mockVerifier,
      blockTime: 100,
      viewTimeout: 500,
    })
    const finalized: Block[] = []
    consensus.onBlockFinalized((block) => finalized.push(block))
    consensus.start()
    return { key, consensus, timer, finalized }
  }

  describe('an equivocating proposer', () => {
    /**
     * The canonical Byzantine leader, and the reason PBFT has three phases
     * instead of two: it proposes block A to one group of replicas and block
     * B to another, at the same view and the same sequence, with every
     * message correctly signed.
     *
     * n = 4, f = 1, quorum = 3. The leader is the Byzantine one, so the three
     * honest replicas are split 1 / 2. Whichever way they split, the group of
     * one can reach at most 2 PREPAREs (itself plus the liar) and never
     * prepares at all. Only the group of two can reach quorum, and it does so
     * on a single block.
     *
     * The property under test is NOT "something threw" — nothing throws, and
     * a Byzantine leader is entitled to be ignored silently. It is that the
     * honest replicas do not commit two different blocks at one sequence.
     */
    it('cannot get two honest replicas to commit different blocks at the same sequence', async () => {
      const byz = makeTestKey(1) // leader for view 0
      const k2 = makeTestKey(2)
      const k3 = makeTestKey(3)
      const k4 = makeTestKey(4)
      // n = 4, f = 1, quorum = 3 (asserted in validator-set.test.ts; not
      // re-asserted here, so that breaking the quorum rule shows up as the
      // safety failure below rather than as a failed precondition).
      const validators = new ValidatorSet([byz, k2, k3, k4])

      const p2 = honestPeer(k2, validators)
      const p3 = honestPeer(k3, validators)
      const p4 = honestPeer(k4, validators)

      const liar = new ByzantinePeer(byz, network.createTransport(byz), byzOpts(validators))

      // Block A to {k2}; block B to {k3, k4}. Same view, same sequence.
      const blockA = makeBlock(1n, byz, 0xaa)
      const blockB = makeBlock(1n, byz, 0xbb)
      const [digestA, digestB] = await liar.equivocate({
        view: 0n,
        sequence: 1n,
        groups: [
          { targets: [k2], block: blockA },
          { targets: [k3, k4], block: blockB },
        ],
      })
      expect(toHex(digestA)).not.toBe(toHex(digestB))

      await network.drainAll()

      // Every honest replica that finalized anything at this sequence
      // finalized the SAME block. This is the safety property; the count is
      // secondary.
      const finalizedTags = new Set(
        [...p2.finalized, ...p3.finalized, ...p4.finalized].map(blockTag),
      )
      expect(finalizedTags.size).toBeLessThanOrEqual(1)

      // And concretely: the isolated replica never even prepared, because it
      // could only ever see 2 of the 3 PREPAREs block A needs.
      expect(p2.finalized).toHaveLength(0)
      expect(p2.consensus.phase).toBe(PBFTPhase.PrePrepared)

      // The two-replica group did reach quorum, on block B and only block B —
      // stated so this test cannot pass by nothing happening at all.
      expect(p3.finalized).toHaveLength(1)
      expect(p4.finalized).toHaveLength(1)
      expect(blockTag(p3.finalized[0])).toBe(0xbb)
      expect(blockTag(p4.finalized[0])).toBe(0xbb)

      for (const p of [p2, p3, p4]) p.consensus.stop()
    })

    /**
     * The same attack at n = 3, where the old quorum rule was fatal.
     *
     * n = 3 gives f = floor((3-1)/3) = 0, so the old `2f + 1` rule made the
     * quorum ONE: a replica reached its own PREPARE quorum on its own vote
     * and finalized alone. An equivocating leader then hands each of the two
     * honest replicas a different block and both commit it — a fork, from a
     * single faulty node, with no forged signatures anywhere.
     *
     * `n - f` makes the quorum 3 at n = 3: the two honest replicas each see
     * 2 PREPAREs and neither commits. Liveness is lost (correctly — n = 3
     * tolerates zero faults) but safety holds.
     */
    it('cannot fork a 3-validator set, where the old 2f+1 quorum let one liar split it', async () => {
      const byz = makeTestKey(1) // leader for view 0
      const k2 = makeTestKey(2)
      const k3 = makeTestKey(3)
      // n = 3 gives f = 0, so 2f+1 would be a quorum of ONE — a replica
      // finalizing on its own vote. n-f gives 3. (Quorum arithmetic is
      // asserted in validator-set.test.ts; deliberately not re-asserted here,
      // so that reverting the rule fails this test on the fork below.)
      const validators = new ValidatorSet([byz, k2, k3])

      const p2 = honestPeer(k2, validators)
      const p3 = honestPeer(k3, validators)

      const liar = new ByzantinePeer(byz, network.createTransport(byz), byzOpts(validators))
      await liar.equivocate({
        view: 0n,
        sequence: 1n,
        groups: [
          { targets: [k2], block: makeBlock(1n, byz, 0xaa) },
          { targets: [k3], block: makeBlock(1n, byz, 0xbb) },
        ],
      })
      await network.drainAll()

      // The assertion that matters: the two honest replicas did not commit
      // conflicting blocks.
      const tags = new Set([...p2.finalized, ...p3.finalized].map(blockTag))
      expect(tags.size).toBeLessThanOrEqual(1)

      // Concretely, at n = 3 nothing commits at all — one Byzantine node out
      // of three is over the tolerance, so stalling is the correct outcome.
      expect(p2.finalized).toHaveLength(0)
      expect(p3.finalized).toHaveLength(0)

      for (const p of [p2, p3]) p.consensus.stop()
    })
  })

  describe('a conflicting re-proposal after a view change', () => {
    /**
     * A block reaches a PREPARE quorum in view 0 among the replicas that can
     * still hear each other, but never reaches a COMMIT quorum. The replica on
     * the far side of the split never learns it happened, and it leads view 1.
     * Left to itself it would propose a DIFFERENT block at the same height --
     * not maliciously, just ignorantly, which is why this cannot be dismissed
     * as "don't run a Byzantine leader". The VIEW-CHANGEs tell it (raijin#68).
     */
    it('is not made by an honest leader that never saw the prepared block: it learns of it and re-proposes it', async () => {
      const byz = makeTestKey(1) // leader for view 0
      const k2 = makeTestKey(2) // leader for view 1
      const k3 = makeTestKey(3)
      const k4 = makeTestKey(4)
      const validators = new ValidatorSet([byz, k2, k3, k4])

      const p2 = honestPeer(k2, validators)
      const p3 = honestPeer(k3, validators)
      const p4 = honestPeer(k4, validators)

      // The view-0 leader tells k3 and k4 about block X and says nothing to
      // k2, and withholds its COMMIT: X is prepared, one vote short of final.
      const blockX = makeBlock(1n, byz, 0x11)
      const liar = new ByzantinePeer(byz, network.createTransport(byz), byzOpts(validators))
      await liar.equivocate({
        view: 0n,
        sequence: 1n,
        groups: [{ targets: [k3, k4], block: blockX }],
        commit: false,
      })
      await settle()

      expect(p3.consensus.phase).toBe(PBFTPhase.Prepared)
      expect(p4.consensus.phase).toBe(PBFTPhase.Prepared)
      expect(p2.consensus.phase).toBe(PBFTPhase.Idle)
      expect(p2.consensus.exportSyncState().prepared).toBeNull()

      for (const p of [p2, p3, p4]) p.timer.advance(600)
      await settle()

      for (const p of [p2, p3, p4]) {
        expect(p.consensus.currentView).toBe(1n)
        expect(p.finalized.map(blockTag)).toEqual([0x11])
      }

      for (const p of [p2, p3, p4]) p.consensus.stop()
    })

    /**
     * The same, with a new leader that prepared the block itself. Becoming
     * leader is enough to make it re-propose what it already knows was
     * prepared, and the cluster should actually finalize on it, not just fail
     * to fork.
     *
     * Block X prepares on {k2, k3} this time (k2 is the leader of the next
     * view), with the Byzantine leader withholding its own COMMIT so X
     * stalls one vote short of a COMMIT quorum — prepared, not committed,
     * same as the previous test, except now the future new leader is one of
     * the two honest preparers instead of being ignorant of the round.
     */
    it('a new leader that already prepared the block automatically re-proposes and finalizes it', async () => {
      const byz = makeTestKey(1) // leader for view 0
      const k2 = makeTestKey(2) // leader for view 1
      const k3 = makeTestKey(3)
      const k4 = makeTestKey(4)
      const validators = new ValidatorSet([byz, k2, k3, k4])

      const p2 = honestPeer(k2, validators)
      const p3 = honestPeer(k3, validators)
      const p4 = honestPeer(k4, validators)

      const blockX = makeBlock(1n, byz, 0x33)
      const liar = new ByzantinePeer(byz, network.createTransport(byz), byzOpts(validators))
      await liar.equivocate({
        view: 0n,
        sequence: 1n,
        groups: [{ targets: [k2, k3], block: blockX }],
        commit: false,
      })
      await settle()

      // Prepared (2 honest + the liar's forged PREPARE = quorum 3), not
      // committed (2 honest commits only — the liar withheld its COMMIT).
      expect(p2.consensus.phase).toBe(PBFTPhase.Prepared)
      expect(p3.consensus.phase).toBe(PBFTPhase.Prepared)
      // k4 never saw a proposal at all.
      expect(p4.consensus.phase).toBe(PBFTPhase.Idle)
      expect([...p2.finalized, ...p3.finalized, ...p4.finalized]).toHaveLength(0)

      // ── View change to view 1 — k2, the new leader, already prepared X ──
      for (const p of [p2, p3, p4]) p.timer.advance(600)
      await settle()

      for (const p of [p2, p3, p4]) expect(p.consensus.currentView).toBe(1n)
      expect(p2.consensus.isLeader).toBe(true)

      // No external propose() call anywhere in this test: becoming leader
      // must be enough by itself. The whole cluster converges on X.
      for (const p of [p2, p3, p4]) {
        expect(p.finalized).toHaveLength(1)
        expect(blockTag(p.finalized[0])).toBe(0x33)
      }

      for (const p of [p2, p3, p4]) p.consensus.stop()
    })
  })

  describe('an equivocating voter', () => {
    /**
     * A validator that votes for a block nobody proposed, at the same view
     * and sequence as the one that was.
     *
     * Vote sets are keyed by digest, so a vote for a phantom block lands in
     * its own bucket and cannot carry the real block over the line. That
     * sounds obvious; it is the difference between counting "who has voted"
     * and counting "who has voted *for this block*", and only the second one
     * is a quorum.
     *
     * The round here is deliberately balanced on exactly this: the real block
     * has two of the three votes it needs, and the liar holds the third.
     */
    it('cannot advance a block by spending its vote on a different one', async () => {
      const k1 = makeTestKey(1) // honest leader
      const k2 = makeTestKey(2) // honest
      const k3 = makeTestKey(3) // honest, silent for now
      const byz = makeTestKey(4)
      const validators = new ValidatorSet([k1, k2, k3, byz])

      const p1 = honestPeer(k1, validators)

      const real = makeBlock(1n, k1, 0x33)
      await p1.consensus.propose(real)
      await settle()

      const realDigest = await ByzantinePeer.digestOf(real)
      const phantomDigest = await ByzantinePeer.digestOf(makeBlock(1n, k1, 0x44))

      // One honest vote for the real block: {leader, k2} = 2 of 3.
      const honest2 = new ByzantinePeer(k2, network.createTransport(k2), { ...byzOpts(validators), listen: false })
      await honest2.prepare([k1], 0n, 1n, realDigest)

      // The liar holds the third vote and spends it on a block nobody
      // proposed — correctly signed, right view, right sequence, wrong block.
      // It commits to the phantom too, for good measure.
      const liar = new ByzantinePeer(byz, network.createTransport(byz), { ...byzOpts(validators), listen: false })
      await liar.prepare([k1], 0n, 1n, phantomDigest)
      await liar.commit([k1], 0n, 1n, phantomDigest)
      await settle()

      // The real block is still one vote short, and nothing finalized.
      expect(p1.finalized).toHaveLength(0)
      expect(p1.consensus.phase).toBe(PBFTPhase.PrePrepared)

      // One genuine vote for the real block is all that was missing — so the
      // round was healthy and the liar's vote was the only thing withheld.
      const honest3 = new ByzantinePeer(k3, network.createTransport(k3), { ...byzOpts(validators), listen: false })
      await honest3.prepare([k1], 0n, 1n, realDigest)
      await settle()
      expect(p1.consensus.phase).toBe(PBFTPhase.Prepared)

      p1.consensus.stop()
    })

    /**
     * The same validator sending the same valid vote over and over.
     *
     * Quorum counts distinct validators, not messages. A repeated vote is
     * indistinguishable from a re-broadcast on a lossy link, so this must be
     * handled by counting, not by rejecting — and it is the cheapest possible
     * attack: no forgery, no timing, just say it again.
     */
    it('cannot reach quorum by repeating one valid vote', async () => {
      const k1 = makeTestKey(1) // honest leader
      const k2 = makeTestKey(2)
      const k3 = makeTestKey(3)
      const byz = makeTestKey(4)
      const validators = new ValidatorSet([k1, k2, k3, byz])

      const p1 = honestPeer(k1, validators)

      const block = makeBlock(1n, k1, 0x55)
      await p1.consensus.propose(block)
      await settle()
      const digest = await ByzantinePeer.digestOf(block)

      // k2 and k3 are silent. The liar repeats its one vote five times —
      // enough to clear a quorum of 3 if messages were counted.
      const liar = new ByzantinePeer(byz, network.createTransport(byz), { ...byzOpts(validators), listen: false })
      for (let i = 0; i < 5; i++) {
        await liar.prepare([k1], 0n, 1n, digest)
        await liar.commit([k1], 0n, 1n, digest)
      }
      await settle()

      // Two distinct validators have voted (leader + liar); quorum is 3.
      expect(p1.finalized).toHaveLength(0)
      expect(p1.consensus.phase).toBe(PBFTPhase.PrePrepared)

      p1.consensus.stop()
    })
  })

  describe('a vote replayed into another phase', () => {
    /**
     * A PREPARE is broadcast to every peer, so every peer holds one. If a
     * PREPARE and a COMMIT sign the same bytes, then holding a validator's
     * PREPARE *is* holding its COMMIT, and the commit phase proves nothing —
     * one silent eavesdropper can finalize a block that no quorum ever
     * committed.
     *
     * Unlike the message-level test in pbft.test.ts, the signatures replayed
     * here are not hand-built: the Byzantine node harvested them off the wire
     * from votes real peers actually broadcast. That is how the attack would
     * happen, and it is why `voteDigest` puts the phase inside the signed
     * bytes.
     */
    it('cannot turn PREPAREs it overheard into the COMMITs a block still needs', async () => {
      const k1 = makeTestKey(1) // honest leader under test
      const k2 = makeTestKey(2)
      const k3 = makeTestKey(3)
      const byz = makeTestKey(4)
      const validators = new ValidatorSet([k1, k2, k3, byz])

      const p1 = honestPeer(k1, validators)

      // The eavesdropper: registered on the network, sends nothing of its own,
      // and relays through a transport that lets it choose the `from` it
      // announces. That last part is not cheating — the in-memory networks
      // here bind `from` to the sending transport, which authenticates every
      // peer for free and is precisely what a real relay, gossip hub or
      // signalling server does NOT do. `PBFTConsensus` is written for that
      // world: it treats `from` as a claim and puts the phase, view and
      // sequence inside the signed bytes so the claim can be settled.
      const liar = new ByzantinePeer(byz, network.createTransport(byz), {
        ...byzOpts(validators),
        spoof: (identity) => network.createTransport(identity),
      })

      const block = makeBlock(1n, k1, 0x66)
      await p1.consensus.propose(block)
      await settle()
      const digest = await ByzantinePeer.digestOf(block)

      // k2 and k3 prepare and then go quiet before committing (a crash
      // between phases — the ordinary case, not an attack). Their PREPAREs go
      // to the leader and, being broadcasts, to the eavesdropper as well.
      for (const key of [k2, k3]) {
        const peer = new ByzantinePeer(key, network.createTransport(key), { ...byzOpts(validators), listen: false })
        await peer.prepare([k1, byz], 0n, 1n, digest)
      }
      await settle()

      // The leader now has a PREPARE quorum and has sent its own COMMIT, so
      // the block sits one short of finalizing: commits = {k1}, needs 3.
      expect(p1.consensus.phase).toBe(PBFTPhase.Prepared)
      expect(p1.finalized).toHaveLength(0)

      // The eavesdropper really did capture two PREPAREs off the wire.
      const captured = liar.overheardPrepares().filter((m) => toHex(m.from) !== toHex(k1))
      expect(captured).toHaveLength(2)

      // Replay them at the leader as COMMITs from their original signers,
      // signatures untouched. Under a bare-digest signing scheme these are
      // valid COMMITs from k2 and k3 and the block finalizes.
      for (const prepare of captured) {
        liar.replayAs([k1], prepare, { type: 'commit' })
      }
      await settle()

      expect(p1.finalized).toHaveLength(0)
      expect(p1.consensus.phase).toBe(PBFTPhase.Prepared)

      p1.consensus.stop()
    })
  })

  describe('prepared certificates in VIEW-CHANGE (raijin#68)', () => {
    const k1 = makeTestKey(1) // leader for view 0
    const k2 = makeTestKey(2) // leader for view 1
    const k3 = makeTestKey(3) // leader for view 2
    const k4 = makeTestKey(4)
    let validators: ValidatorSet

    beforeEach(() => {
      validators = new ValidatorSet([k1, k2, k3, k4])
    })

    /** A validator played by the test: it holds the key and says what we like. */
    const puppet = (key: Uint8Array) =>
      new ByzantinePeer(key, network.createTransport(key), { ...byzOpts(validators), listen: false })

    const certify = (block: Block, view = 0n, sequence = 1n, signers = [k1, k3, k4]) =>
      makeCertificate({ chainId: CHAIN_ID, validators, signers, view, sequence, block })

    describe('a forged certificate', () => {
      const forgeries: Record<string, (genuine: PreparedCertificate) => PreparedCertificate | Promise<PreparedCertificate>> = {
        'too few PREPAREs': (c) => ({ ...c, prepares: c.prepares.slice(0, 2) }),
        'one PREPARE repeated': (c) => ({ ...c, prepares: [c.prepares[0], c.prepares[0], c.prepares[0]] }),
        'one validator signing in the names of others': (c) => ({
          ...c,
          prepares: c.prepares.map((p) => ({ ...p, signature: c.prepares[2].signature })),
        }),
        'a signer outside the validator set': async (c) => ({
          ...c,
          prepares: [...c.prepares.slice(0, 2), ...(await certify(c.block, 0n, 1n, [makeTestKey(9)])).prepares],
        }),
        'PREPAREs from another round': async (c) => ({ ...c, prepares: (await certify(c.block, 0n, 2n)).prepares }),
        'PREPAREs for another block': async (c) => ({ ...c, prepares: (await certify(makeBlock(1n, k1, 0x99))).prepares }),
        'a view that has not happened yet': (c) => certify(c.block, 1n),
        'a header that is not the one prepared': (c) => ({ ...c, block: makeBlock(1n, k1, 0x99) }),
        // The digest covers only the header, so this one hashes correctly.
        'transactions that were not in the prepared block': (c) => ({
          ...c,
          block: {
            ...c.block,
            transactions: [{
              from: k4, to: k4, value: 1n, nonce: 0n, chainId: CHAIN_ID,
              data: new Uint8Array([TransactionType.Transfer]), signature: new Uint8Array(32),
            }],
          },
        }),
      }

      for (const [name, forge] of Object.entries(forgeries)) {
        it(`with ${name} voids the VIEW-CHANGE carrying it`, async () => {
          const p2 = honestPeer(k2, validators)
          const genuine = await certify(makeBlock(1n, k1, 0x11))

          // Two that count would do: k2 joins them (raijin#74) and that is a quorum.
          await puppet(k1).viewChange([k2], 1n, 1n)
          await puppet(k4).viewChange([k2], 1n, 1n, await forge(genuine))
          await settle()
          expect(p2.consensus.currentView, 'one valid VIEW-CHANGE moves nobody').toBe(0n)

          // The same message with the genuine certificate completes it.
          await puppet(k4).viewChange([k2], 1n, 1n, genuine)
          await settle()
          expect(p2.consensus.currentView).toBe(1n)
          expect(p2.consensus.exportSyncState().prePrepare?.digest).toEqual(genuine.digest)

          p2.consensus.stop()
        })
      }

      it('cannot be made by stripping the certificate from an honest VIEW-CHANGE', async () => {
        const p4 = honestPeer(k4, validators)
        const honest = await puppet(k3).viewChange([], 1n, 1n, await certify(makeBlock(1n, k1, 0x11)))
        const viewChanges = [
          await puppet(k1).viewChange([], 1n, 1n),
          await puppet(k2).viewChange([], 1n, 1n),
          { ...honest, prepared: null },
        ]
        puppet(k2).sendTo(k4, { type: 'new-view', view: 1n, viewChanges })
        await settle()
        expect(p4.consensus.currentView).toBe(0n)
        p4.consensus.stop()
      })
    })

    /** k3 and k4 enter view 1 on a quorum that names block X; k2 leads it. */
    async function enterViewOneWith(certificate: PreparedCertificate) {
      const p3 = honestPeer(k3, validators)
      const p4 = honestPeer(k4, validators)
      const viewChanges = [
        await puppet(k1).viewChange([k3, k4], 1n, 1n, certificate),
        await puppet(k2).viewChange([k3, k4], 1n, 1n),
        await puppet(k3).viewChange([k4], 1n, 1n),
      ]
      puppet(k2).sendToAll([k3, k4], { type: 'new-view', view: 1n, viewChanges })
      await settle()
      for (const p of [p3, p4]) expect(p.consensus.currentView).toBe(1n)
      return { p3, p4, viewChanges }
    }

    it('a leader that ignores a valid certificate is refused, however it excuses itself', async () => {
      const blockX = makeBlock(1n, k1, 0x11)
      const blockY = makeBlock(1n, k2, 0x22)
      const { p3, p4, viewChanges } = await enterViewOneWith(await certify(blockX))
      const leader = puppet(k2)

      const excuses = {
        'says nothing': [],
        'shows the quorum that names X': viewChanges,
        'strips X from it': viewChanges.map((vc) => ({ ...vc, prepared: null })),
        'leaves the VIEW-CHANGE naming X out': viewChanges.slice(1),
        'repeats another in its place': [viewChanges[1], viewChanges[1], viewChanges[2]],
      }
      let sequence = 1n
      for (const [excuse, shown] of Object.entries(excuses)) {
        // At X's own sequence and at later ones: raijin#68 was a rival that
        // got through simply by using the next sequence.
        await leader.prePrepare([k3, k4], 1n, sequence++, blockY, shown)
        await settle()
        for (const p of [p3, p4]) expect(p.consensus.phase, excuse).toBe(PBFTPhase.Idle)
      }

      // Re-proposing X is fine, so the rule is not simply "refuse everything".
      await leader.prePrepare([k3, k4], 1n, 1n, blockX, viewChanges)
      await settle()
      for (const p of [p3, p4]) expect(p.consensus.phase).not.toBe(PBFTPhase.Idle)

      for (const p of [p3, p4]) p.consensus.stop()
    })

    it('a leader whose own quorum did not name the certificate may propose afresh, if it shows that quorum', async () => {
      // k3 and k4 heard of X from k1. The leader heard from k2, k3 and k4
      // instead, none of which prepared X: so X cannot have been finalized,
      // and the leader never knew about it.
      const blockY = makeBlock(1n, k2, 0x22)
      const { p3, p4, viewChanges } = await enterViewOneWith(await certify(makeBlock(1n, k1, 0x11)))
      const without = [viewChanges[1], viewChanges[2], await puppet(k4).viewChange([], 1n, 1n)]

      await puppet(k2).prePrepare([k3, k4], 1n, 2n, blockY, without)
      await settle()
      for (const p of [p3, p4]) expect(p.consensus.phase).not.toBe(PBFTPhase.Idle)

      for (const p of [p3, p4]) p.consensus.stop()
    })

    it('of two certificates for one height, the one from the higher view is re-proposed', async () => {
      const p3 = honestPeer(k3, validators)
      const older = await certify(makeBlock(1n, k1, 0x11), 0n, 5n) // higher sequence, lower view
      const newer = await certify(makeBlock(1n, k2, 0x22), 1n, 2n)

      await puppet(k1).viewChange([k3], 2n, 5n, older)
      await puppet(k2).viewChange([k3], 2n, 2n, newer)
      await puppet(k4).viewChange([k3], 2n, 5n, older)
      await settle()

      expect(p3.consensus.currentView).toBe(2n)
      expect(p3.consensus.exportSyncState().prePrepare?.digest).toEqual(newer.digest)
      p3.consensus.stop()
    })

    it('a validator that already finalized the block still reports it, and votes again so others can finish', async () => {
      const p1 = honestPeer(k1, validators)
      const p2 = honestPeer(k2, validators)
      const blockX = makeBlock(1n, k1, 0x11)
      const digest = await ByzantinePeer.digestOf(blockX)

      // k3 (honest) and k4 (the liar) vote only where p1 can hear them. p1
      // finalizes X; p2 has the proposal but no quorum.
      await p1.consensus.propose(blockX)
      for (const key of [k3, k4]) {
        await puppet(key).prepare([k1], 0n, 1n, digest)
        await puppet(key).commit([k1], 0n, 1n, digest)
      }
      await settle()
      expect(p1.finalized.map(blockTag)).toEqual([0x11])
      expect(p2.finalized).toHaveLength(0)

      // k3 goes quiet and k4 lies about having prepared X, so p1 is the only
      // one left who can tell the new leader.
      await puppet(k4).viewChange([k1, k2], 1n, 1n)
      for (const p of [p1, p2]) p.timer.advance(600)
      await settle()
      expect(p2.consensus.currentView).toBe(1n)
      expect(p2.consensus.exportSyncState().prePrepare?.digest).toEqual(digest)

      // k3 is back. With p1 voting again, that makes a quorum.
      await puppet(k3).prepare([k2], 1n, 1n, digest)
      await puppet(k3).commit([k2], 1n, 1n, digest)
      await settle()
      expect(p2.finalized.map(blockTag)).toEqual([0x11])
      expect(p1.finalized, 'and p1 does not execute it twice').toHaveLength(1)

      for (const p of [p1, p2]) p.consensus.stop()
    })

    it('one validator cannot cast votes in the names of others', async () => {
      const p1 = honestPeer(k1, validators)
      const block = makeBlock(1n, k1, 0x11)
      await p1.consensus.propose(block)
      const digest = await ByzantinePeer.digestOf(block)
      const liar = puppet(k4)
      const signature = await liar.signVote('prepare', 0n, 1n, digest)
      // Genuinely signed by k4 and sent by k4; only the name inside is wrong.
      for (const from of [k2, k3, k4]) {
        liar.sendTo(k1, { type: 'prepare', view: 0n, sequence: 1n, digest, from, signature })
      }
      await settle()
      expect(p1.consensus.phase).toBe(PBFTPhase.PrePrepared)
      p1.consensus.stop()
    })

    it('a quorum for one block does not prepare or finalize another', async () => {
      const p2 = honestPeer(k2, validators)
      const digestB = await ByzantinePeer.digestOf(makeBlock(1n, k1, 0x22))
      await puppet(k1).prePrepare([k2], 0n, 1n, makeBlock(1n, k1, 0x11))
      for (const key of [k1, k3, k4]) {
        await puppet(key).prepare([k2], 0n, 1n, digestB)
        await puppet(key).commit([k2], 0n, 1n, digestB)
      }
      await settle()
      expect(p2.consensus.phase).toBe(PBFTPhase.PrePrepared)
      expect(p2.finalized).toHaveLength(0)
      expect(p2.consensus.exportSyncState().prepared).toBeNull()
      p2.consensus.stop()
    })

    it('a second proposal for the same round gets no PREPARE', async () => {
      const p2 = honestPeer(k2, validators)
      const heard = new ByzantinePeer(k3, network.createTransport(k3), byzOpts(validators))
      await puppet(k1).prePrepare([k2], 0n, 1n, makeBlock(1n, k1, 0x11))
      await puppet(k1).prePrepare([k2], 0n, 1n, makeBlock(1n, k1, 0x22))
      await settle()
      expect(heard.overheardPrepares()).toHaveLength(1)
      p2.consensus.stop()
    })
  })
})
