/**
 * Faulty validators that sign as many messages as they like: votes for blocks
 * nobody proposed, two proposals for one round, requests for ever later views.
 * The engine keeps one vote per validator and round, and one view request per
 * validator. These runs check that this costs the others neither a block nor
 * their agreement, and that what they hold stays small.
 *
 * Messages are reordered, lost, repeated and left lying for rounds, timeouts are
 * uneven, and validators restart from their recorded votes. Then the network
 * heals, but the faulty ones go on. RAIJIN_SEEDS=100 runs seeds 1 to 100.
 */
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { describe, it, expect } from 'vitest'
import { StateMachine, InMemoryStateStore, blockHash, encodeBlockHeader, toHex, type Block } from '@johnhenry/raijin-core'
import type { ConsensusMessage } from '@johnhenry/raijin-consensus'
// The source, as in `orchestrator.ts`: one build, one `epoch()`.
import { PBFTConsensus, ValidatorSet } from '../../consensus/src/index.js'
import { MockTimer, ByzantinePeer, mockSign, mockVerifier, makeTestKey, EMPTY_TX_ROOT } from '../../consensus/test/helpers.js'
import { cryptoIdle } from '../src/crypto-activity.js'
import { PartitionableNetwork } from '../src/network/partitionable-network.js'
import { SeededPRNG } from '../src/network/seeded-prng.js'

const VIEW_TIMEOUT = 10_000
/** Longer than any backoff between two requests of one validator. */
const LONGEST_WAIT = 60_000

interface Member {
  key: Uint8Array
  engine: PBFTConsensus
  timer: MockTimer
  tip: Block | null
  /** What survives a restart, besides `tip`. */
  readonly store: InMemoryStateStore
  votes: Uint8Array | null
  /** Every message from a faulty validator that reached this process. */
  received: WeakRef<ConsensusMessage>[]
}

class Cluster {
  readonly network = new PartitionableNetwork()
  readonly prng: SeededPRNG
  readonly honest: Member[] = []
  faulty: ByzantinePeer[] = []
  /** Header bytes by height, of every block an honest validator finalized. */
  readonly final = new Map<bigint, Set<string>>()
  /** Whether messages are lost and repeated. */
  lossy = true
  /** Kept in every member's configuration once set, as the validator README says. */
  unsafeDiscardVotesAtHeight?: bigint

  constructor(seed: number, public validators: Uint8Array[], readonly faulted: Uint8Array[]) {
    this.prng = new SeededPRNG(seed)
    this.network.setPRNG(new SeededPRNG(seed + 1_000_000))
    this.network.setDeliveryOrder('random')
  }

  static async boot(seed: number, size: number, faults: number): Promise<Cluster> {
    const keys = Array.from({ length: size }, (_, i) => makeTestKey(i + 1))
    // Not always the same ones: who is faulty decides which views they lead.
    const first = seed % size
    const faulted = Array.from({ length: faults }, (_, i) => keys[(first + i) % size])
    const cluster = new Cluster(seed, keys, faulted)
    cluster.joinFaulty()
    for (const key of keys) {
      if (faulted.includes(key)) continue
      const member: Member = {
        key, tip: null, votes: null, store: new InMemoryStateStore(), received: [], timer: null!, engine: null!,
      }
      cluster.honest.push(member)
      await cluster.start(member)
    }
    return cluster
  }

  /** The faulty validators, signing for the set as it is now. */
  joinFaulty(): void {
    this.faulty = this.validators.filter((k) => this.faulted.includes(k)).map((key) =>
      new ByzantinePeer(key, this.network.createTransport(key), {
        chainId: 1n, validators: new ValidatorSet(this.validators),
      }))
  }

  /** A new process for `member`, with what it had on disk. */
  async start(member: Member): Promise<void> {
    const wire = this.network.reconnect(member.key)
    const received: WeakRef<ConsensusMessage>[] = []
    const timer = new MockTimer()
    const send = (to: Uint8Array, msg: ConsensusMessage) => {
      const copies = !this.lossy ? 1 : this.prng.nextBool(0.15) ? 0 : this.prng.nextBool(0.1) ? 2 : 1
      for (let i = 0; i < copies; i++) wire.send(to, msg)
    }
    const engine = new PBFTConsensus({
      identity: member.key,
      chainId: 1n,
      validators: new ValidatorSet(this.validators),
      transport: {
        broadcast: (msg) => { for (const to of this.validators) if (to !== member.key) send(to, msg) },
        send,
        onMessage: (handler) => wire.onMessage((from, msg) => {
          if (this.faulted.some((k) => toHex(k) === toHex(from))) received.push(new WeakRef(msg))
          return handler(from, msg)
        }),
      },
      timer,
      stateMachine: new StateMachine(member.store, mockVerifier, { chainId: 1n } as never),
      sign: mockSign(member.key),
      verify: mockVerifier,
      viewTimeout: VIEW_TIMEOUT,
      voteStore: {
        load: async () => member.votes,
        save: async (record) => { if (member.engine === engine) member.votes = record },
      },
      unsafeDiscardVotesAtHeight: this.unsafeDiscardVotesAtHeight,
    })
    engine.onBlockFinalized((block) => {
      const { number } = block.header
      this.final.set(number, (this.final.get(number) ?? new Set()).add(toHex(encodeBlockHeader(block.header))))
      if (member.engine === engine) member.tip = block
    })
    Object.assign(member, { engine, timer, received })
    if (member.tip) await engine.seedFinalized(member.tip)
    await engine.restore()
    engine.start()
  }

  stop(member: Member): void {
    member.engine.stop()
    this.network.disconnect(member.key)
  }

  height(member: Member): bigint {
    return member.tip?.header.number ?? 0n
  }

  highest(): Member {
    return this.honest.reduce((x, y) => (this.height(y) > this.height(x) ? y : x))
  }

  /** Deliver everything, or only so many messages: the others will be late. */
  async settle(limit = Infinity): Promise<void> {
    let delivered = 0
    let before: number
    do {
      await cryptoIdle()
      before = delivered
      while (delivered < limit && await this.network.deliver()) delivered++
    } while (delivered > before)
  }

  async blockAfter(tip: Block | null, proposer: Uint8Array, timestamp: number): Promise<Block> {
    return {
      header: {
        number: (tip?.header.number ?? 0n) + 1n,
        parentHash: tip ? await blockHash(tip) : new Uint8Array(32),
        stateRoot: new Uint8Array(32),
        txRoot: EMPTY_TX_ROOT,
        receiptRoot: new Uint8Array(32),
        timestamp, // tells proposals apart
        proposer,
      },
      transactions: [],
      signatures: [],
    }
  }

  /** Every honest leader proposes. */
  async propose(): Promise<void> {
    for (const { engine, key, tip } of this.honest) {
      if (!engine.isLeader) continue
      const block = await this.blockAfter(tip, key, Number(engine.currentView) * 10 + 1)
      await engine.propose(block).catch(() => {}) // busy, or leaving the view
    }
  }

  /** What the faulty validators send in one round, each honest one its own. */
  async flood(count: number): Promise<void> {
    const { prng } = this
    for (const peer of this.faulty) {
      for (const { key: to, engine, tip } of this.honest) {
        const view = engine.currentView
        const from = engine.currentSequence > 0n ? engine.currentSequence - 1n : 0n
        const round = () => from + BigInt(prng.nextInt(4))
        const votes = peer.received.flatMap(({ msg }) => (msg.type === 'prepare' || msg.type === 'commit' ? [msg] : []))
        for (let i = 0; i < count; i++) {
          const junk = new Uint8Array(32).map(() => prng.nextInt(256))
          const kind = prng.nextInt(10)
          if (kind < 4) await peer.prepare([to], view, round(), junk)
          else if (kind < 7) await peer.commit([to], view, round(), junk)
          else if (kind < 8) await peer.viewChange([to], view + 1n + BigInt(prng.nextInt(50)), round())
          else if (votes.length > 0) { // as it should have, perhaps, or for a round long past
            const vote = votes[Math.max(0, votes.length - 1 - prng.nextInt(30))]
            await peer[prng.nextBool(0.5) ? 'prepare' : 'commit']([to], vote.view, vote.sequence, vote.digest)
          }
        }
        // A different block for everybody, and one for the round after it.
        if (engine.currentLeader.every((byte, i) => byte === peer.publicKey[i])) {
          const quorum = engine.exportSyncState().viewChangeJustification
          for (const ahead of [1n, 2n]) {
            const block = await this.blockAfter(tip, peer.publicKey, prng.nextInt(3))
            const digest = await peer.prePrepare([to], view, engine.currentSequence + ahead, block, quorum)
            await peer.prepare([to], view, engine.currentSequence + ahead, digest)
          }
        }
      }
      peer.received.splice(0, peer.received.length - 200)
    }
  }

  /** Bring `member` up to date from `peer`, as `ValidatorNode.syncFrom` does. */
  async sync(member: Member, peer: Member): Promise<void> {
    if (!peer.tip || this.height(peer) <= this.height(member)) return
    const { tip } = peer
    const consensus = peer.engine.exportSyncState()
    member.store.importData(peer.store.exportData())
    member.tip = tip
    await member.engine.seedFinalized(tip)
    await member.engine.importSyncState(consensus)
  }

  async chaos(rounds: number): Promise<void> {
    const { prng } = this
    for (let round = 0; round < rounds; round++) {
      await this.propose()
      await this.flood(6)
      await this.settle(prng.nextInt(120))
      for (const { timer } of this.honest) if (prng.nextBool(0.3)) timer.advance(VIEW_TIMEOUT)
      if (prng.nextBool(0.2)) await this.sync(prng.pick(this.honest), prng.pick(this.honest))
      if (prng.nextBool(0.2)) {
        const member = prng.pick(this.honest)
        this.stop(member)
        await this.start(member)
      }
    }
    await this.settle()
  }

  /** Nothing is lost from here on. Whether `blocks` more become final. */
  async heal(blocks: bigint, rounds = 25): Promise<boolean> {
    this.lossy = false
    const goal = this.height(this.highest()) + blocks
    for (let round = 0; round < rounds; round++) {
      for (const m of this.honest) await this.sync(m, this.highest())
      if (this.honest.every((m) => this.height(m) >= goal)) return true
      for (const { timer } of this.honest) timer.advance(LONGEST_WAIT)
      await this.settle()
      await this.propose()
      await this.flood(6)
      await this.settle()
    }
    return false
  }

  /** The most messages of the faulty validators any one member still holds. */
  held(): number {
    setFlagsFromString('--expose-gc')
    runInNewContext('gc')()
    return Math.max(...this.honest.map(({ received }) => received.filter((ref) => ref.deref()).length))
  }

  expectNoFork(context: string): void {
    for (const [height, headers] of this.final) expect(headers.size, `${context} blocks at height ${height}`).toBe(1)
  }
}

const seeds = (some: number[]) => (process.env.RAIJIN_SEEDS
  ? Array.from({ length: Number(process.env.RAIJIN_SEEDS) }, (_, i) => i + 1)
  : some)

/** Per faulty validator: a PREPARE and a COMMIT of this round, two of each seen
 *  early, two proposals, a view request, and one of these in each of the two
 *  proofs the engine keeps (its view's and its certificate's). */
const MOST_HELD = 11

describe('validators that sign without end', () => {
  it.each([[4, 1], [7, 2]])('of %i validators, %i cannot fork, stop or fill the others', async (size, faults) => {
    const stuck: number[] = []
    for (const seed of seeds([1, 2, 3])) {
      const cluster = await Cluster.boot(seed, size, faults)
      await cluster.chaos(20)
      if (!(await cluster.heal(3n))) stuck.push(seed)
      cluster.expectNoFork(`seed ${seed}:`)

      for (let i = 0; i < 5; i++) await cluster.flood(60)
      await cluster.settle()
      expect(cluster.held(), `seed ${seed}: messages held`).toBeLessThanOrEqual(MOST_HELD * faults)
    }
    expect(stuck, 'seeds that never got going again').toEqual([])
  }, 1_800_000)

  /**
   * Seven validators, of which three are gone for good. The other four, one of
   * them faulty, go on alone (see `halted-recovery.test.ts`).
   */
  it('do not keep a halted chain from restarting without the lost validators', async () => {
    const stuck: number[] = []
    for (const seed of seeds([1, 2, 3])) {
      const cluster = await Cluster.boot(seed, 7, 1)
      await cluster.chaos(10)
      await cluster.heal(1n)
      for (const m of cluster.honest) await cluster.sync(m, cluster.highest())

      for (const m of cluster.honest.splice(3)) cluster.stop(m)
      cluster.lossy = true
      await cluster.chaos(2) // what the lost ones voted for may still become final
      for (const m of cluster.honest) await cluster.sync(m, cluster.highest())
      const height = cluster.height(cluster.highest())
      await cluster.chaos(5)
      expect(cluster.height(cluster.highest()), `seed ${seed}: four of seven`).toBe(height)

      // Stop every one of them before the first starts again.
      for (const m of cluster.honest) cluster.stop(m)
      const kept = [...cluster.honest.map((m) => m.key), ...cluster.faulted]
      cluster.validators = cluster.validators.filter((k) => kept.includes(k))
      cluster.joinFaulty()
      cluster.unsafeDiscardVotesAtHeight = height + 1n
      const discarded: boolean[] = []
      for (const m of cluster.honest) {
        const recorded = m.votes !== null
        await cluster.start(m)
        discarded.push(m.engine.votesDiscarded === recorded)
      }
      expect(discarded).toEqual([true, true, true])

      // Restarts in the middle keep the new votes.
      for (let round = 0; round < 3; round++) {
        await cluster.propose()
        await cluster.flood(6)
        await cluster.settle(60)
        const member = cluster.prng.pick(cluster.honest)
        const voted = member.engine.phase !== 'idle'
        cluster.stop(member)
        await cluster.start(member)
        if (voted) expect(member.engine.votesDiscarded, `seed ${seed}: new votes`).toBe(false)
      }
      await cluster.chaos(10)
      if (!(await cluster.heal(3n))) stuck.push(seed)
      cluster.expectNoFork(`seed ${seed}:`)
      expect(cluster.held(), `seed ${seed}: messages held`).toBeLessThanOrEqual(MOST_HELD)
    }
    expect(stuck, 'seeds that never got going again').toEqual([])
  }, 1_800_000)
})
