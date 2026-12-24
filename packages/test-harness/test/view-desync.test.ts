/**
 * Validators left in different views by a validator-set change (raijin#74).
 *
 * A quorum of VIEW-CHANGE messages is signed under the set of its moment, so
 * once the set has changed nobody can use it to bring a peer to the same view.
 * Validators that took over the new set in different views then each asked for
 * "my view + 1", for ever, and no request got a quorum. They have to join each
 * other's requests instead: `f + 1` for views above one's own are enough.
 *
 * These run the engine itself rather than `ValidatorNode`, which does not
 * expose set changes.
 */
import { describe, it, expect } from 'vitest'
import { StateMachine, InMemoryStateStore, blockHash, encodeBlockHeader, toHex, type Block } from '@johnhenry/raijin-core'
import type { ConsensusMessage } from '@johnhenry/raijin-consensus'
// The source, as in `orchestrator.ts`: one build, one `epoch()`.
import { PBFTConsensus, ValidatorSet } from '../../consensus/src/index.js'
import { MockTimer, mockSign, mockVerifier, makeTestKey, EMPTY_TX_ROOT } from '../../consensus/test/helpers.js'
import { PartitionableNetwork } from '../src/network/partitionable-network.js'
import { SeededPRNG } from '../src/network/seeded-prng.js'

const VIEW_TIMEOUT = 10_000
/** Longer than any backoff between two requests of one validator. */
const LONGEST_WAIT = 60_000

interface Member {
  name: string
  key: Uint8Array
  engine: PBFTConsensus
  validators: ValidatorSet
  store: InMemoryStateStore
  timer: MockTimer
  /** Header bytes by height, for every block this member finalized itself. */
  final: Map<bigint, string>
  tip: Block | null
}

class Cluster {
  readonly network = new PartitionableNetwork()
  readonly members: Member[]
  /** Consulted for every message and recipient. */
  copies: (from: string, to: string, msg: ConsensusMessage) => number = () => 1

  /** `setAt(h)` names the validators, in order, that decide block `h + 1`. */
  constructor(names: string[], readonly setAt: (height: bigint) => string[]) {
    const key = new Map(names.map((name, i) => [name, makeTestKey(i + 1)]))
    this.members = names.map((name) => {
      const wire = this.network.createTransport(key.get(name)!)
      const store = new InMemoryStateStore()
      const timer = new MockTimer()
      const validators = new ValidatorSet(setAt(0n).map((n) => key.get(n)!))
      const send = (to: string, msg: ConsensusMessage) => {
        for (let i = this.copies(name, to, msg); i > 0; i--) wire.send(key.get(to)!, msg)
      }
      const engine = new PBFTConsensus({
        identity: key.get(name)!,
        chainId: 1n,
        validators,
        transport: {
          onMessage: (handler) => wire.onMessage(handler),
          broadcast: (msg) => { for (const to of names) if (to !== name) send(to, msg) },
          send: (to, msg) => send(names[to[0] - 1], msg),
        },
        timer,
        stateMachine: new StateMachine(store, mockVerifier, { chainId: 1n } as never),
        sign: mockSign(key.get(name)!),
        verify: mockVerifier,
        viewTimeout: VIEW_TIMEOUT,
      })
      const member: Member = { name, key: key.get(name)!, engine, validators, store, timer, final: new Map(), tip: null }
      engine.onBlockFinalized((block) => {
        member.tip = block
        member.final.set(block.header.number, toHex(encodeBlockHeader(block.header)))
        this.configure(member, block.header.number)
      })
      return member
    })
    for (const { engine } of this.members) engine.start()
  }

  get(name: string): Member {
    return this.members.find((m) => m.name === name)!
  }

  height(member: Member): bigint {
    return member.tip?.header.number ?? 0n
  }

  /** The members that decide the block after `member`'s last one. */
  current(member: Member): Member[] {
    return this.setAt(this.height(member)).map((n) => this.get(n))
  }

  /** Give `member` the validators that follow block `height`. */
  configure(member: Member, height: bigint): void {
    for (const key of member.validators.all()) member.validators.remove(key)
    for (const name of this.setAt(height)) member.validators.add(this.get(name).key)
  }

  /** Deliver until nothing more comes, also not from work still going on. */
  async settle(): Promise<void> {
    for (let quiet = 0; quiet < 6;) {
      if (await this.network.drainAll()) quiet = 0
      else quiet++
      await new Promise((r) => setTimeout(r, 1))
    }
  }

  async wait(ms: number, members = this.members): Promise<void> {
    for (const { timer } of members) timer.advance(ms)
    await this.settle()
  }

  /** Everyone who may propose does. */
  async propose(): Promise<void> {
    for (const m of this.members) {
      if (!m.engine.isLeader) continue
      const block: Block = {
        header: {
          number: this.height(m) + 1n,
          parentHash: m.tip ? await blockHash(m.tip) : new Uint8Array(32),
          stateRoot: new Uint8Array(32),
          txRoot: EMPTY_TX_ROOT,
          receiptRoot: new Uint8Array(32),
          timestamp: Number(m.engine.currentView) * 10 + m.key[0], // tells proposals apart
          proposer: m.key,
        },
        transactions: [],
        signatures: [],
      }
      await m.engine.propose(block).catch(() => {}) // busy, or leaving the view
      await this.settle()
    }
  }

  /** Bring `member` up to date from `peer`, as `ValidatorNode.syncFrom` does. */
  async sync(member: Member, peer: Member): Promise<void> {
    if (!peer.tip || this.height(peer) <= this.height(member)) return
    const { tip } = peer
    const consensus = peer.engine.exportSyncState()
    member.store.importData(peer.store.exportData())
    member.tip = tip
    this.configure(member, tip.header.number)
    await member.engine.seedFinalized(tip)
    // Throws if the peer entered its view under another set. That is the case
    // these tests are about: the member keeps its view.
    await member.engine.importSyncState(consensus).catch(() => {})
    await this.settle()
  }

  expectNoFork(context = ''): void {
    const byHeight = new Map<bigint, Set<string>>()
    for (const { final } of this.members) {
      for (const [height, header] of final) {
        byHeight.set(height, (byHeight.get(height) ?? new Set()).add(header))
      }
    }
    for (const [height, headers] of byHeight) expect(headers.size, `${context} blocks at height ${height}`).toBe(1)
  }
}

/**
 * Four validators, b having just replaced x: a and b finalized block 1 in
 * view 1 and took over the new set there; c and d finalized it in view 2.
 */
async function splitAcrossViews(): Promise<Cluster> {
  const cluster = new Cluster(['a', 'b', 'c', 'd', 'x'], (height) => (height === 0n ? ['a', 'x', 'c', 'd'] : ['a', 'c', 'd', 'b']))

  // Nobody proposes in view 0. In view 1, x does, but the COMMITs reach only a and b.
  await cluster.wait(VIEW_TIMEOUT)
  cluster.copies = (_from, to, msg) => (msg.type === 'commit' && !['a', 'b'].includes(to) ? 0 : 1)
  await cluster.propose()
  expect(['a', 'b', 'c', 'd', 'x'].map((n) => cluster.height(cluster.get(n)))).toEqual([1n, 1n, 0n, 0n, 0n])

  // c, d and x time out together, still under the old set, and decide it in view 2.
  cluster.copies = () => 1
  await cluster.wait(VIEW_TIMEOUT, ['c', 'd', 'x'].map((n) => cluster.get(n)))
  expect(['a', 'b', 'c', 'd'].map((n) => cluster.height(cluster.get(n)))).toEqual([1n, 1n, 1n, 1n])
  expect(['a', 'b', 'c', 'd'].map((n) => cluster.get(n).engine.currentView)).toEqual([1n, 1n, 2n, 2n])
  return cluster
}

describe('validators in different views after a set change (raijin#74)', () => {
  it('two in view 1 and two in view 2 meet in one view and go on', async () => {
    const cluster = await splitAcrossViews()

    // No message is lost from here on.
    for (let round = 0; round < 10; round++) {
      await cluster.wait(LONGEST_WAIT)
      await cluster.propose()
    }

    const heights = ['a', 'b', 'c', 'd'].map((n) => cluster.height(cluster.get(n)))
    expect(heights.every((h) => h >= 2n), `heights ${heights}`).toBe(true)
    cluster.expectNoFork()
  })

  it('with a validator offline as well it can take until that one is back', async () => {
    const cluster = await splitAcrossViews()
    const rounds = async (n: number) => {
      for (let round = 0; round < n; round++) {
        await cluster.wait(LONGEST_WAIT)
        await cluster.propose()
      }
      return ['a', 'b', 'd'].map((n) => cluster.height(cluster.get(n)))
    }

    // a and b want view 2, d alone wants view 3: neither a quorum nor f + 1.
    cluster.copies = (from, to) => (from === 'c' || to === 'c' ? 0 : 1)
    expect(await rounds(5)).toEqual([1n, 1n, 1n])

    cluster.copies = () => 1
    expect((await rounds(5)).every((h) => h >= 2n)).toBe(true)
    cluster.expectNoFork()
  })
})

describe('randomized validator-set changes', () => {
  /**
   * Six members, four validators at a time, one replaced every second height.
   * Messages are reordered, lost and repeated and timeouts are uneven for a
   * while; then the network heals.
   */
  async function run(seed: number): Promise<{ stuck: boolean; splits: number }> {
    const names = ['a', 'b', 'c', 'd', 'e', 'f']
    const setAt = (height: bigint) => {
      const start = Number(height / 2n) % names.length
      return [0, 1, 2, 3].map((i) => names[(start + i) % names.length])
    }
    const prng = new SeededPRNG(seed)
    const cluster = new Cluster(names, setAt)
    cluster.network.setPRNG(new SeededPRNG(seed + 1_000_000))
    cluster.network.setDeliveryOrder('random')
    cluster.copies = () => (prng.nextBool(0.2) ? 0 : prng.nextBool(0.1) ? 2 : 1)

    const highest = () => cluster.members.reduce((x, y) => (cluster.height(y) > cluster.height(x) ? y : x))
    let splits = 0
    for (let round = 0; round < 25; round++) {
      await cluster.propose()
      for (const m of cluster.members) if (prng.nextBool(0.5)) await cluster.wait(VIEW_TIMEOUT, [m])
      if (prng.nextBool(0.3)) await cluster.sync(prng.pick(cluster.members), prng.pick(cluster.members))
      const members = cluster.current(highest())
      if (new Set(members.map((m) => m.engine.currentView)).size > 1) splits++
    }

    cluster.copies = () => 1
    const before = cluster.height(highest())
    for (let round = 0; round < 12 && cluster.height(highest()) < before + 3n; round++) {
      for (const m of cluster.members) await cluster.sync(m, highest())
      await cluster.wait(LONGEST_WAIT)
      await cluster.propose()
    }
    cluster.expectNoFork(`seed ${seed}:`)
    return { stuck: cluster.height(highest()) < before + 3n, splits }
  }

  it('never forks, and goes on once messages get through', async () => {
    // Without the rule, 13, 25, 33 and 45 never get going again. For more:
    // RAIJIN_SEEDS=100 runs seeds 1 to 100.
    const seeds = process.env.RAIJIN_SEEDS
      ? Array.from({ length: Number(process.env.RAIJIN_SEEDS) }, (_, i) => i + 1)
      : [1, 2, 3, 13, 25, 33, 45]
    const stuck: number[] = []
    let splits = 0
    for (const seed of seeds) {
      const result = await run(seed)
      splits += result.splits
      if (result.stuck) stuck.push(seed)
    }
    expect(splits, 'validators did get into different views').toBeGreaterThan(0)
    expect(stuck, 'seeds that never got going again').toEqual([])
  }, 600_000)
})
