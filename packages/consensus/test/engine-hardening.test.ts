/**
 * What one engine must not let a single key do: hold unbounded memory with
 * votes, proposals or VIEW-CHANGE requests, or count a vote toward the quorum
 * of a validator set it is not in.
 */
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { describe, it, expect } from 'vitest'
import { StateMachine, InMemoryStateStore, blockHash, equal, type Block } from '@johnhenry/raijin-core'
import {
  PBFTConsensus, PBFTPhase, ValidatorSet, voteDigest, preparedDigest,
  type ConsensusMessage, type PrePrepareMessage, type ViewChangeMessage, type VotePhase,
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

/** How many of `count` messages are still in memory once `node` has handled them. */
async function kept(
  node: { receive(msg: ConsensusMessage & { from: Uint8Array }): Promise<void> },
  count: number,
  make: (i: number) => Promise<ConsensusMessage & { from: Uint8Array }>,
): Promise<number> {
  const refs: WeakRef<ConsensusMessage>[] = []
  for (let i = 0; i < count; i++) {
    const msg = await make(i)
    refs.push(new WeakRef(msg))
    await node.receive(msg)
  }
  await settle()
  setFlagsFromString('--expose-gc')
  runInNewContext('gc')()
  return refs.filter((ref) => ref.deref()).length
}

const sign = async (from: Uint8Array, phase: VotePhase, view: bigint, digest: Uint8Array, set = members, sequence = 1n) =>
  mockSign(from)(await voteDigest({
    phase, chainId: 1n, epoch: await new ValidatorSet(set).epoch(), view, sequence, digest,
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
/** A vote of `from` for the block with this digest, whatever that is. */
const voteFor = async (
  from: Uint8Array, type: 'prepare' | 'commit', digest: Uint8Array, sequence = 1n, view = 0n, set = members,
) => ({ type, view, sequence, digest, from, signature: await sign(from, type, view, digest, set, sequence) } as const)
const propose = async (f: Block, sequence = 1n, set = members): Promise<PrePrepareMessage> => {
  const digest = await blockHash(f)
  const signature = await sign(set[0], 'pre-prepare', 0n, digest, set, sequence)
  return { type: 'pre-prepare', view: 0n, sequence, block: f, digest, from: set[0], signature, viewChanges: [] }
}
const proposal = (set = members) => propose(block(), 1n, set)
/** A digest of no block anyone knows. */
const junk = (i: number) => new Uint8Array(32).fill(0xee).with(0, i & 255).with(1, i >> 8)

describe('VIEW-CHANGE requests held for one sender', () => {
  it('are one, however many views it asks for', async () => {
    const node = boot(a)
    // The last, and the loop's own `msg`.
    expect(await kept(node, 300, (i) => request(b, BigInt(i) + 2n))).toBeLessThanOrEqual(2)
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

describe.each(['prepare', 'commit'] as const)('%s messages held for one sender', (type) => {
  it('are one while a block is being decided, however many blocks it votes for', async () => {
    const node = boot(b)
    await node.receive(await proposal())
    expect(await kept(node, 300, (i) => voteFor(d, type, junk(i)))).toBeLessThanOrEqual(2)
  })

  it('are one between two blocks', async () => {
    const node = boot(b)
    await finalizeX(node)
    expect(await kept(node, 300, (i) => voteFor(d, type, junk(i)))).toBeLessThanOrEqual(2)
  })

  it('are one for the next round, seen early', async () => {
    const node = boot(b)
    await node.receive(await proposal())
    expect(await kept(node, 300, (i) => voteFor(d, type, junk(i), 2n))).toBeLessThanOrEqual(2)
  })

  it('are a few in a view without a proposal, for however many rounds', async () => {
    const node = boot(c)
    for (const from of [a, b, d]) await node.receive(await request(from, 1n))
    expect(node.engine.currentView).toBe(1n)
    expect(await kept(node, 300, (i) => voteFor(d, type, junk(i), BigInt(i % 30) + 1n, 1n))).toBeLessThanOrEqual(3)
  })
})

/** Everyone else's votes for X. */
async function finalizeX(node: ReturnType<typeof boot>): Promise<void> {
  await node.receive(await proposal())
  for (const type of ['prepare', 'commit'] as const) {
    for (const from of [a, c]) await node.receive(await vote(from, type))
  }
  expect(node.final.length).toBe(1)
}

/** The block after `parent`. */
const after = async (parent: Block): Promise<Block> => ({
  ...X, header: { ...X.header, number: parent.header.number + 1n, parentHash: await blockHash(parent) },
})

describe('one vote per validator and round', () => {
  it('counts a validator that votes for other blocks before and after the right one', async () => {
    const node = boot(b)
    await node.receive(await voteFor(c, 'prepare', junk(1)))
    await node.receive(await proposal())
    for (const type of ['prepare', 'commit'] as const) {
      await node.receive(await voteFor(c, type, junk(2)))
      await node.receive(await vote(c, type))
      await node.receive(await voteFor(c, type, junk(3)))
      await node.receive(await vote(a, type))
    }
    expect(node.final.length).toBe(1)
  })

  it('does not count one vote for two blocks', async () => {
    const node = boot(b)
    await node.receive(await proposal())
    for (let i = 0; i < 5; i++) await node.receive(await voteFor(d, 'prepare', junk(i)))
    await node.receive(await vote(d, 'prepare'))
    await node.receive(await vote(d, 'prepare'))
    expect(node.engine.phase).toBe(PBFTPhase.PrePrepared)
    await node.receive(await vote(c, 'prepare'))
    expect(node.engine.phase).toBe(PBFTPhase.Prepared)
  })

  it('cannot take a slot from anybody else, in this round or the next', async () => {
    const node = boot(b)
    await node.receive(await proposal())
    for (const sequence of [1n, 2n]) {
      for (const type of ['prepare', 'commit'] as const) {
        for (let i = 0; i < 20; i++) await node.receive(await voteFor(d, type, junk(i), sequence))
      }
    }
    for (const type of ['prepare', 'commit'] as const) {
      for (const from of [a, c]) await node.receive(await vote(from, type))
    }
    const next = await after(node.final[0])
    const digest = await blockHash(next)
    for (const type of ['commit', 'prepare'] as const) { // before the proposal, COMMITs first
      for (const from of [a, c]) await node.receive(await voteFor(from, type, digest, 2n))
      for (let i = 0; i < 20; i++) await node.receive(await voteFor(d, type, junk(i), 2n))
    }
    await node.receive(await propose(next, 2n))
    expect(node.final.map((f) => f.header.number)).toEqual([1n, 2n])
  })

  it('a late vote for the last block does not replace one for the next at the same sequence', async () => {
    // A leader that restarted without its votes numbers its rounds from 1 again.
    const node = boot(b)
    await finalizeX(node)
    const next = await after(node.final[0])
    const digest = await blockHash(next)
    for (const type of ['prepare', 'commit'] as const) {
      for (const from of [a, c]) {
        await node.receive(await voteFor(from, type, digest))
        await node.receive(await vote(from, type))
      }
    }
    await node.receive(await propose(next))
    expect(node.final.length).toBe(2)
  })

  it('a vote does not outlive the validator set it was cast under', async () => {
    const node = boot(b)
    await finalizeX(node)
    const second = await after(node.final[0])
    const third = await after(second)
    const digest = await blockHash(third)
    for (const type of ['prepare', 'commit'] as const) await node.receive(await voteFor(d, type, digest))
    node.validators.remove(d)
    await node.engine.seedFinalized(second) // synced from a peer

    const rest = [a, b, c] // all three have to vote
    await node.receive(await propose(third, 1n, rest))
    for (const type of ['prepare', 'commit'] as const) await node.receive(await voteFor(a, type, digest, 1n, 0n, rest))
    expect(node.engine.phase).toBe(PBFTPhase.PrePrepared)
    for (const type of ['prepare', 'commit'] as const) await node.receive(await voteFor(c, type, digest, 1n, 0n, rest))
    expect(node.final.map((f) => f.header.number)).toEqual([1n, 3n])
  })
})

describe('proposals held for the next round', () => {
  it('are one, and the round still goes on with it', async () => {
    const node = boot(b)
    await node.receive(await proposal())
    const early = (i: number) => propose({ ...X, header: { ...X.header, number: 2n, timestamp: i } }, 2n)
    expect(await kept(node, 100, early)).toBeLessThanOrEqual(2)
    for (const type of ['prepare', 'commit'] as const) {
      for (const from of [a, c]) await node.receive(await vote(from, type))
    }
    const next = await after(node.final[0])
    await node.receive(await propose(next, 2n))
    expect(node.engine.phase).toBe(PBFTPhase.PrePrepared)
  })

  it('are one, also if the rounds they follow were skipped by a sync', async () => {
    const node = boot(b)
    let next = block()
    const early = async (i: number) => {
      if (i > 0) {
        await node.engine.seedFinalized(next)
        next = await after(next)
      }
      const sequence = 2n * BigInt(i) + 1n
      await node.receive(await propose(next, sequence))
      expect(node.engine.phase).toBe(PBFTPhase.PrePrepared)
      return propose(X, sequence + 1n)
    }
    expect(await kept(node, 30, early)).toBeLessThanOrEqual(2)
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

  it('counts a quorum it already holds when the proposal arrives', async () => {
    // Synced from a leader that has claimed round 1 but not sent the proposal yet.
    const node = boot(e)
    await node.engine.importSyncState({ ...boot(a).engine.exportSyncState(), sequence: 1n })
    for (const type of ['commit', 'prepare'] as const) {
      for (const from of [a, b, c]) await node.receive(await vote(from, type))
    }
    expect(node.final).toEqual([])
    await node.receive(await proposal())
    expect(node.final.length).toBe(1)
    expect(node.types()).toEqual([])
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
