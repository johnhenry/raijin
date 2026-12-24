/**
 * What one engine must not let a single key do: hold unbounded memory with
 * VIEW-CHANGE requests, or count its own vote toward the quorum of a validator
 * set it is not in.
 */
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { describe, it, expect } from 'vitest'
import { StateMachine, InMemoryStateStore, blockHash, equal, type Block } from '@johnhenry/raijin-core'
import {
  PBFTConsensus, PBFTPhase, ValidatorSet, voteDigest, preparedDigest,
  type ConsensusMessage, type ViewChangeMessage, type VotePhase,
} from '../src/index.js'
import { MockTimer, mockVerifier, mockSign, makeTestKey, EMPTY_TX_ROOT } from './helpers.js'

// n = 4, f = 1, quorum 3. e is not a validator.
const [a, b, c, d, e] = [1, 2, 3, 4, 5].map(makeTestKey)
const members = [a, b, c, d]
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 2)) }

/** One real engine. The rest of the network is the test. */
function boot(identity: Uint8Array, set = members) {
  let handler: (from: Uint8Array, msg: ConsensusMessage) => unknown = () => {}
  const sent: ConsensusMessage[] = []
  const final: Block[] = []
  const timer = new MockTimer()
  const validators = new ValidatorSet(set)
  const engine = new PBFTConsensus({
    identity, chainId: 1n, validators, timer,
    transport: {
      broadcast: (msg) => { sent.push(msg) },
      send: (_to, msg) => { sent.push(msg) },
      onMessage: (h) => { handler = h },
    },
    stateMachine: new StateMachine(new InMemoryStateStore(), mockVerifier, { chainId: 1n } as never),
    sign: mockSign(identity),
    verify: mockVerifier,
  })
  engine.onBlockFinalized((f) => final.push(f))
  engine.start()
  const receive = async (msg: ConsensusMessage & { from: Uint8Array }) => { await handler(msg.from, msg) }
  return { engine, sent, final, timer, validators, receive, types: () => sent.map((m) => m.type) }
}

const sign = async (from: Uint8Array, phase: VotePhase, view: bigint, digest: Uint8Array, set = members) =>
  mockSign(from)(await voteDigest({
    phase, chainId: 1n, epoch: await new ValidatorSet(set).epoch(), view, sequence: 1n, digest,
  }))
const request = async (from: Uint8Array, newView: bigint): Promise<ViewChangeMessage> => ({
  type: 'view-change', newView, sequence: 1n, prepared: null, from,
  signature: await sign(from, 'view-change', newView, await preparedDigest(null)),
})
const X: Block = {
  header: {
    number: 1n, parentHash: new Uint8Array(32), stateRoot: new Uint8Array(32),
    txRoot: EMPTY_TX_ROOT, receiptRoot: new Uint8Array(32), timestamp: 1, proposer: a,
  },
  transactions: [],
  signatures: [],
}
const block = (): Block => ({ ...X, header: { ...X.header } })
const vote = async (from: Uint8Array, type: 'prepare' | 'commit', set = members) => {
  const digest = await blockHash(X)
  return { type, view: 0n, sequence: 1n, digest, from, signature: await sign(from, type, 0n, digest, set) } as const
}
const proposal = async (set = members) => {
  const digest = await blockHash(X)
  const signature = await sign(set[0], 'pre-prepare', 0n, digest, set)
  return { type: 'pre-prepare', view: 0n, sequence: 1n, block: block(), digest, from: set[0], signature, viewChanges: [] } as const
}

describe('VIEW-CHANGE requests held for one sender', () => {
  it('are one, however many views it asks for', async () => {
    const node = boot(a)
    const refs: WeakRef<ViewChangeMessage>[] = []
    for (let view = 2n; view < 302n; view++) {
      const msg = await request(b, view)
      refs.push(new WeakRef(msg))
      await node.receive(msg)
    }
    await settle()
    setFlagsFromString('--expose-gc')
    runInNewContext('gc')()
    expect(refs.filter((r) => r.deref()).length).toBeLessThanOrEqual(2) // the last, and the loop's own `msg`
    expect(node.types()).toEqual([])
  })

  it('are the highest, whatever order they come in', async () => {
    const node = boot(a)
    await node.receive(await request(b, 5n))
    await node.receive(await request(b, 2n)) // late, or replayed
    await node.receive(await request(c, 4n))
    expect(node.sent.flatMap((m) => (m.type === 'view-change' ? [m.newView] : []))).toEqual([4n])
    await node.receive(await request(d, 5n))
    await node.receive(await request(c, 5n))
    expect(node.engine.currentView).toBe(5n)
  })

  it('do not take a view from the others: a quorum without that sender still enters it', async () => {
    const node = boot(a)
    await node.receive(await request(b, 1_000n))
    for (const from of [c, d]) await node.receive(await request(from, 1n))
    node.timer.advance(10_000)
    await settle()
    expect(node.engine.currentView).toBe(1n)
  })

  it('keep the quorum of a view being entered, if a sender asks for more meanwhile', async () => {
    const quorum = await Promise.all([a, c, d].map((from) => request(from, 1n)))
    const later = await Promise.all([a, c].map((from) => request(from, 9n)))

    const node = boot(b)
    await node.receive(await proposal())
    for (const from of [a, c]) await node.receive(await vote(from, 'prepare'))
    await node.receive(await vote(a, 'commit'))
    const apply = StateMachine.prototype.applyBlock
    const last = await vote(c, 'commit')
    StateMachine.prototype.applyBlock = async function (f) {
      for (const msg of quorum) void node.receive(msg)
      await settle()
      for (const msg of later) void node.receive(msg)
      await settle()
      return apply.call(this, f)
    }
    try {
      await node.receive(last)
      await settle()
    } finally {
      StateMachine.prototype.applyBlock = apply
    }
    const announced = node.sent.find((m) => m.type === 'new-view')
    expect(announced?.type === 'new-view' && announced.viewChanges.length).toBeGreaterThanOrEqual(3)
    expect(announced?.type === 'new-view' && announced.viewChanges.every((v) => v.newView === announced.view)).toBe(true)
  })
})

describe('an engine whose identity is not in the validator set', () => {
  it('needs a full quorum of validators to finalize', async () => {
    const node = boot(e)
    await node.receive(await proposal())
    for (const from of [a, b]) await node.receive(await vote(from, 'prepare'))
    expect(node.engine.phase).toBe(PBFTPhase.PrePrepared)
    await node.receive(await vote(c, 'prepare'))
    expect(node.engine.phase).toBe(PBFTPhase.Prepared)
    for (const from of [a, b]) await node.receive(await vote(from, 'commit'))
    expect(node.final).toEqual([])
    await node.receive(await vote(c, 'commit'))
    expect(node.final.length).toBe(1)
    expect(node.types()).toEqual([])
  })

  it('does not finalize on its own when there is one validator', async () => {
    const node = boot(e, [a])
    await node.receive(await proposal([a]))
    expect(node.final).toEqual([])
    await node.receive(await vote(a, 'commit', [a]))
    await node.receive(await vote(a, 'prepare', [a]))
    expect(node.final.length).toBe(1) // also with the COMMIT first
  })

  it('does not ask for views, and follows a quorum that does', async () => {
    const node = boot(e)
    node.timer.advance(10_000)
    await settle()
    for (const from of [a, b]) await node.receive(await request(from, 1n))
    expect(node.engine.currentView).toBe(0n)
    expect(node.types()).toEqual([])
    await node.receive(await proposal()) // it is still following view 0
    expect(node.engine.phase).toBe(PBFTPhase.PrePrepared)
    await node.receive(await request(c, 1n))
    expect(node.engine.currentView).toBe(1n)
    const announced = node.sent.find((m) => m.type === 'new-view')
    expect(announced?.type === 'new-view' && announced.viewChanges.some((v) => equal(v.from, e))).toBe(false)
  })

  it('starts to vote when it is added', async () => {
    const node = boot(e)
    node.validators.add(e)
    await node.receive(await proposal())
    for (const type of ['prepare', 'commit'] as const) {
      for (const from of [a, b, c]) await node.receive(await vote(from, type))
    }
    expect(node.final.length).toBe(1)
    expect(node.types()).toEqual([])
    node.timer.advance(10_000)
    await settle()
    expect(node.types()).toEqual(['view-change'])
  })
})
