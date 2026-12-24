/**
 * Joining others in a later view: on `f + 1` VIEW-CHANGE messages for views
 * above its own, a validator asks for the smallest of them (raijin#74).
 *
 * The cluster-level scenario is in the test harness (`view-desync.test.ts`).
 * These hold one engine to the rule, and to what it must not do afterwards.
 */
import { describe, it, expect } from 'vitest'
import { StateMachine, InMemoryStateStore, blockHash, type Block } from '@johnhenry/raijin-core'
import {
  PBFTConsensus, PBFTPhase, ValidatorSet, voteDigest, preparedDigest,
  type ConsensusMessage, type PrePrepareMessage, type ViewChangeMessage, type VotePhase, type VoteStore,
} from '../src/index.js'
import { MockTimer, mockVerifier, mockSign, makeTestKey, EMPTY_TX_ROOT } from './helpers.js'

// n = 4, f = 1, quorum 3. Leaders of views 0 to 4: a, b, c, d, a.
const [a, b, c, d] = [1, 2, 3, 4].map(makeTestKey)
const members = [a, b, c, d]
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 2)) }

class Disk implements VoteStore {
  record: Uint8Array | null = null
  broken = false
  async load() { return this.record }
  async save(record: Uint8Array) {
    if (this.broken) throw new Error('disk full')
    this.record = record
  }
}

/** One real engine. The rest of the network is the test. */
async function boot(identity: Uint8Array, voteStore?: VoteStore) {
  let handler: (from: Uint8Array, msg: ConsensusMessage) => unknown = () => {}
  const sent: ConsensusMessage[] = []
  const timer = new MockTimer()
  const engine = new PBFTConsensus({
    identity, chainId: 1n, validators: new ValidatorSet(members), timer, voteStore,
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
  return {
    engine, sent, timer,
    receive: async (msg: ConsensusMessage & { from: Uint8Array }) => { await handler(msg.from, msg) },
    newView: async (view: bigint, viewChanges: ViewChangeMessage[]) => {
      await handler(viewChanges[0].from, { type: 'new-view', view, viewChanges })
    },
    /** The views it asked for, in order. */
    asked: () => sent.flatMap((m) => (m.type === 'view-change' ? [m.newView] : [])),
  }
}

const sign = async (from: Uint8Array, phase: VotePhase, view: bigint, digest: Uint8Array) =>
  mockSign(from)(await voteDigest({
    phase, chainId: 1n, epoch: await new ValidatorSet(members).epoch(), view, sequence: 1n, digest,
  }))
const request = async (from: Uint8Array, newView: bigint): Promise<ViewChangeMessage> => ({
  type: 'view-change', newView, sequence: 1n, prepared: null, from,
  signature: await sign(from, 'view-change', newView, await preparedDigest(null)),
})
const requests = (view: bigint, from: Uint8Array[]) => Promise.all(from.map((key) => request(key, view)))
const block = (proposer: Uint8Array): Block => ({
  header: {
    number: 1n, parentHash: new Uint8Array(32), stateRoot: new Uint8Array(32),
    txRoot: EMPTY_TX_ROOT, receiptRoot: new Uint8Array(32), timestamp: 1, proposer,
  },
  transactions: [],
  signatures: [],
})
const proposal = async (from: Uint8Array, view: bigint, viewChanges: ViewChangeMessage[]): Promise<PrePrepareMessage> => {
  const digest = await blockHash(block(from))
  return {
    type: 'pre-prepare', view, sequence: 1n, block: block(from), digest, from,
    signature: await sign(from, 'pre-prepare', view, digest), viewChanges,
  }
}

describe('joining a later view', () => {
  it('takes f + 1 validators: one is not enough, however much it asks for', async () => {
    const node = await boot(a)
    for (const view of [2n, 3n, 4n, 1000n]) await node.receive(await request(b, view))
    expect(node.asked()).toEqual([])
    expect(node.engine.phase).toBe(PBFTPhase.Idle)
    await node.engine.propose(block(a)) // it has not left view 0
    expect(node.sent.map((m) => m.type)).toEqual(['pre-prepare', 'prepare'])
  })

  it('a request that does not verify counts for nothing', async () => {
    const node = await boot(a)
    await node.receive(await request(b, 2n))
    await node.receive({ ...(await request(c, 2n)), newView: 3n })
    expect(node.asked()).toEqual([])
  })

  it('asks for the smallest view, and enters it with a quorum', async () => {
    const node = await boot(a)
    await node.receive(await request(b, 1000n))
    await node.receive(await request(c, 3n))
    expect(node.asked()).toEqual([3n])
    expect(node.engine.currentView).toBe(0n)
    await node.receive(await request(d, 3n))
    expect(node.engine.currentView).toBe(3n)
  })

  it('goes by the last view each validator asked for', async () => {
    const node = await boot(a)
    await node.receive(await request(b, 2n))
    await node.receive(await request(b, 4n))
    await node.receive(await request(c, 5n))
    expect(node.asked()).toEqual([4n])
  })

  it('having asked for a view itself, it joins only later ones', async () => {
    const node = await boot(a)
    node.timer.advance(10_000)
    await settle()
    await node.receive(await request(b, 1n))
    expect(node.asked()).toEqual([1n])
    await node.receive(await request(b, 2n))
    await node.receive(await request(c, 2n))
    expect(node.engine.currentView).toBe(2n)
    expect(node.asked()).toEqual([1n, 2n])
  })

  it('goes on asking for that view, not for an earlier one', async () => {
    const node = await boot(a)
    await node.receive(await request(b, 3n))
    await node.receive(await request(c, 4n))
    node.timer.advance(20_000)
    await settle()
    expect(node.asked()).toEqual([3n, 3n])
  })
})

/** a, in view 0, has asked for view 3 because b and c want 3 and 4. */
async function joined(disk?: Disk) {
  const node = await boot(a, disk)
  await node.receive(await request(b, 3n))
  await node.receive(await request(c, 4n))
  expect(node.asked()).toEqual([3n])
  return node
}

describe('a validator that asked for a view further on (raijin#68)', () => {
  it('does not vote in the views before it, even if it passes through them', async () => {
    const node = await joined()
    const quorum = await requests(2n, [b, c, d])
    await node.newView(2n, quorum)
    expect(node.engine.currentView).toBe(2n)
    node.sent.length = 0

    await node.receive(await proposal(c, 2n, quorum))
    expect(node.engine.phase).toBe(PBFTPhase.Idle)
    expect(node.sent).toEqual([])

    // It votes again from the view it asked for on.
    const later = await requests(3n, [b, c, d])
    await node.newView(3n, later)
    node.sent.length = 0
    await node.receive(await proposal(d, 3n, later))
    expect(node.sent.map((m) => m.type)).toEqual(['prepare'])
  })

  it('does not lead them either', async () => {
    const node = await boot(b)
    await node.receive(await request(c, 3n))
    await node.receive(await request(d, 4n))
    expect(node.asked()).toEqual([3n])
    await node.newView(1n, await requests(1n, [a, c, d]))
    expect(node.engine.isLeader).toBe(true)
    await expect(node.engine.propose(block(b))).rejects.toThrow(/leaving the view/)
    expect(node.engine.phase).toBe(PBFTPhase.Idle)
  })

  it('still knows after a restart', async () => {
    const disk = new Disk()
    await joined(disk)
    const after = await boot(a, disk)
    await after.receive(await proposal(a, 0n, []))
    expect(after.sent).toEqual([])
    after.timer.advance(10_000)
    await settle()
    expect(after.asked()).toEqual([3n])
  })

  it('does not ask before that is saved', async () => {
    const disk = new Disk()
    const node = await boot(a, disk)
    disk.broken = true
    await node.receive(await request(b, 3n))
    await node.receive(await request(c, 4n))
    expect(node.sent).toEqual([])
    disk.broken = false
    node.timer.advance(20_000)
    await settle()
    expect(node.asked()).toEqual([3n])
  })
})
