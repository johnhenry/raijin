/**
 * A validator that restarts must not contradict what it voted for (raijin#69).
 */
import { describe, it, expect } from 'vitest'
import { StateMachine, InMemoryStateStore, blockHash, equal, type Block } from '@johnhenry/raijin-core'
import { PBFTConsensus, ValidatorSet, voteDigest, type ConsensusMessage, type VotePhase, type VoteStore } from '../src/index.js'
import { MockTimer, mockVerifier, mockSign, makeTestKey, EMPTY_TX_ROOT } from './helpers.js'

const keys = [1, 2, 3, 4, 5].map(makeTestKey)
const [a, b, c, d, e] = keys
const old = [a, b, c, d]
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 2)) }

const block = (timestamp: number, number = 1n): Block => ({
  header: {
    number, parentHash: new Uint8Array(32), stateRoot: new Uint8Array(32),
    txRoot: EMPTY_TX_ROOT, receiptRoot: new Uint8Array(32), timestamp, proposer: a,
  },
  transactions: [],
  signatures: [],
})
const [X, Y] = [block(111), block(222)]

/** A disk that survives restarts. */
class Disk implements VoteStore {
  record: Uint8Array | null = null
  broken = false
  async load() { return this.record }
  async save(record: Uint8Array) {
    await new Promise((r) => setTimeout(r, 1))
    if (this.broken) throw new Error('disk full')
    this.record = record
  }
}

/** One real engine. The rest of the network is the test. */
async function boot(identity: Uint8Array, voteStore?: VoteStore, members = old) {
  let handler: (from: Uint8Array, msg: ConsensusMessage) => unknown = () => {}
  const sent: ConsensusMessage[] = []
  const timer = new MockTimer()
  const validators = new ValidatorSet(members)
  const engine = new PBFTConsensus({
    identity, chainId: 1n, validators, timer, voteStore,
    transport: {
      broadcast: (msg) => { sent.push(msg) },
      send: (_to, msg) => { sent.push(msg) },
      onMessage: (h) => { handler = h },
    },
    stateMachine: new StateMachine(new InMemoryStateStore(), mockVerifier, { chainId: 1n } as never),
    sign: mockSign(identity),
    verify: mockVerifier,
  })
  await engine.restore()
  engine.start()
  const receive = async (msg: ConsensusMessage & { from: Uint8Array }) => { await handler(msg.from, msg) }
  return { engine, sent, timer, validators, receive, votes: () => sent.map((m) => m.type) }
}

const sign = async (from: Uint8Array, phase: VotePhase, digest: Uint8Array, members = old) =>
  mockSign(from)(await voteDigest({
    phase, chainId: 1n, epoch: await new ValidatorSet(members).epoch(), view: 0n, sequence: 1n, digest,
  }))
const vote = async (from: Uint8Array, type: 'prepare' | 'commit', of: Block, members = old) => {
  const digest = await blockHash(of)
  return { type, view: 0n, sequence: 1n, digest, from, signature: await sign(from, type, digest, members) } as const
}
const proposal = async (of: Block, members = old) => {
  const digest = await blockHash(of)
  const signature = await sign(members[0], 'pre-prepare', digest, members)
  return { type: 'pre-prepare', view: 0n, sequence: 1n, block: of, digest, from: members[0], signature, viewChanges: [] } as const
}

describe('voteStore', () => {
  it('has to be loaded before the engine starts', () => {
    const engine = new PBFTConsensus({
      identity: b, chainId: 1n, validators: new ValidatorSet(old), timer: new MockTimer(), voteStore: new Disk(),
      transport: { broadcast() {}, send() {}, onMessage() {} },
      stateMachine: new StateMachine(new InMemoryStateStore(), mockVerifier, { chainId: 1n } as never),
      sign: mockSign(b), verify: mockVerifier,
    })
    expect(() => engine.start()).toThrow(/restore\(\)/)
  })

  it('keeps a restarted follower from voting for a second block in the same view', async () => {
    const disk = new Disk()
    const before = await boot(b, disk)
    await before.receive(await proposal(X))
    expect(before.votes()).toEqual(['prepare'])

    const after = await boot(b, disk)
    await after.receive(await proposal(Y))
    expect(after.votes()).toEqual([])
    await after.receive(await proposal(X)) // the same vote again is fine
    expect(after.votes()).toEqual(['prepare'])
  })

  it('forgets without one (control)', async () => {
    await (await boot(b)).receive(await proposal(X))
    const after = await boot(b)
    await after.receive(await proposal(Y))
    expect(after.votes()).toEqual(['prepare'])
  })

  it('keeps a restarted leader from proposing a second block', async () => {
    const disk = new Disk()
    await (await boot(a, disk)).engine.propose(block(111))
    const after = await boot(a, disk)
    await expect(after.engine.propose(block(222))).rejects.toThrow(/Already voted/)
    await after.engine.propose(block(111))
    expect(after.votes()).toEqual(['pre-prepare', 'prepare'])
  })

  it('keeps the certificate, and the decision to leave a view', async () => {
    const disk = new Disk()
    const first = await boot(b, disk)
    await first.receive(await proposal(X))
    for (const from of [a, c]) await first.receive(await vote(from, 'prepare', X))
    expect(first.votes()).toEqual(['prepare', 'commit'])

    const second = await boot(b, disk) // it has not asked to leave view 0 yet
    second.timer.advance(10000)
    await settle()
    const [request] = second.sent
    if (request?.type !== 'view-change') throw new Error('expected a VIEW-CHANGE')
    expect(equal(request.prepared!.digest, await blockHash(X))).toBe(true)

    const third = await boot(b, disk)
    await third.receive(await proposal(X))
    expect(third.votes()).toEqual([])
  })

  it('sends nothing it could not save first', async () => {
    const disk = new Disk()
    const node = await boot(b, disk)
    disk.broken = true
    await node.receive(await proposal(X))
    node.timer.advance(10000)
    await settle()
    expect(node.votes()).toEqual([])

    disk.broken = false // it goes on asking for the next view
    node.timer.advance(20000)
    await settle()
    expect(node.votes()).toEqual(['view-change'])
  })

  it('saves before it sends', async () => {
    const disk = new Disk()
    const onDisk: number[] = []
    let saves = 0
    const node = await boot(b, { load: () => disk.load(), save: async (r) => { await disk.save(r); saves++ } })
    const push = node.sent.push.bind(node.sent)
    node.sent.push = (...m) => { onDisk.push(saves); return push(...m) }
    await node.receive(await proposal(X))
    for (const from of [a, c]) await node.receive(await vote(from, 'prepare', X))
    expect(node.votes()).toEqual(['prepare', 'commit'])
    expect(onDisk).toEqual([1, 2])
  })
})

describe('a change to the validator set', () => {
  const next = [b, c, d, e]

  it('waits until the block being decided is final', async () => {
    const node = await boot(b)
    await node.receive(await proposal(X))
    node.validators.remove(a)
    node.validators.add(e)
    for (const type of ['prepare', 'commit'] as const) {
      for (const from of [a, c]) await node.receive(await vote(from, type, X))
    }
    expect(node.engine.phase).toBe('idle') // finalized with a's votes
    expect(equal(node.engine.currentLeader, b)).toBe(true) // and now b leads view 0
  })

  it('waits across a restart too', async () => {
    const disk = new Disk()
    await (await boot(c, disk)).receive(await proposal(X))
    const after = await boot(c, disk, next)
    expect(equal(after.engine.currentLeader, a)).toBe(true)
    for (const from of [b, d, e]) await after.receive(await vote(from, 'prepare', Y, next))
    await after.receive(await proposal(Y, next))
    expect(after.votes()).toEqual([])
  })

  it('takes effect when the node is given a later final block', async () => {
    const node = await boot(c)
    node.validators.remove(a)
    node.validators.add(e)
    expect(equal(node.engine.currentLeader, a)).toBe(true)
    await node.engine.seedFinalized(block(1, 7n))
    expect(equal(node.engine.currentLeader, b)).toBe(true)
  })
})
