/**
 * A validator that restarts must not contradict what it voted for (raijin#69).
 */
import { describe, it, expect, vi } from 'vitest'
import { StateMachine, InMemoryStateStore, blockHash, encodeBlockHeader, equal, type Block } from '@johnhenry/raijin-core'
import { PBFTConsensus, ValidatorSet, voteDigest, preparedDigest, type ConsensusMessage, type VotePhase, type VoteStore } from '../src/index.js'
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
async function boot(identity: Uint8Array, voteStore?: VoteStore, members = old, tip?: Block, unsafeDiscardVotesAtHeight?: bigint) {
  let handler: (from: Uint8Array, msg: ConsensusMessage) => unknown = () => {}
  const sent: ConsensusMessage[] = []
  const timer = new MockTimer()
  const validators = new ValidatorSet(members)
  const engine = new PBFTConsensus({
    identity, chainId: 1n, validators, timer, voteStore, unsafeDiscardVotesAtHeight,
    transport: {
      broadcast: (msg) => { sent.push(msg) },
      send: (_to, msg) => { sent.push(msg) },
      onMessage: (h) => { handler = h },
    },
    stateMachine: new StateMachine(new InMemoryStateStore(), mockVerifier, { chainId: 1n } as never),
    sign: mockSign(identity),
    verify: mockVerifier,
  })
  if (tip) await engine.seedFinalized(tip)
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

  /** Deliver everything `node` needs from the others to finalize `of`. */
  const finalize = async (node: Awaited<ReturnType<typeof boot>>, of: Block) => {
    for (const type of ['prepare', 'commit'] as const) {
      for (const from of [a, c, d]) void node.receive(await vote(from, type, of))
      await settle()
    }
  }
  const swap = (validators: ValidatorSet) => { validators.remove(a); validators.add(e) }

  it('takes effect at once before the engine has started', async () => {
    const validators = new ValidatorSet([a])
    const engine = new PBFTConsensus({
      identity: a, chainId: 1n, validators, timer: new MockTimer(),
      transport: { broadcast() {}, send() {}, onMessage() {} },
      stateMachine: new StateMachine(new InMemoryStateStore(), mockVerifier, { chainId: 1n } as never),
      sign: mockSign(a), verify: mockVerifier,
    })
    const final: Block[] = []
    engine.onBlockFinalized((f) => final.push(f))
    for (const key of [b, c, d]) validators.add(key)
    engine.start()
    await engine.propose(block(333))
    expect(final).toEqual([]) // one of four is no quorum
  })

  it('is not undone by a record saved while the block was being finalized', async () => {
    const disk = new Disk()
    const node = await boot(b, disk)
    let tip: Block | null = null
    node.engine.onBlockFinalized((f) => { tip = f; swap(node.validators) })
    const final = block(333)
    const commits = await Promise.all([a, c, d].map((from) => vote(from, 'commit', final)))
    await node.receive(await proposal(final))
    for (const from of [a, c, d]) await node.receive(await vote(from, 'prepare', final))

    // The view timer runs out while the final block is being hashed.
    const digest = crypto.subtle.digest.bind(crypto.subtle)
    const spy = vi.spyOn(crypto.subtle, 'digest').mockImplementation(((alg: string, data: Uint8Array) => {
      if (node.engine.phase === 'committed' && equal(new Uint8Array(data), encodeBlockHeader(final.header))) {
        queueMicrotask(() => node.timer.advance(10000))
      }
      return digest(alg, data as BufferSource)
    }) as never)
    try {
      for (const msg of commits) await node.receive(msg)
      await settle()
    } finally {
      spy.mockRestore()
    }
    expect(equal(node.engine.currentLeader, b)).toBe(true)

    const after = await boot(b, disk, next, tip!)
    expect(equal(after.engine.currentLeader, b)).toBe(true)
  })

  it('does not reach votes on the old block that are still being saved', async () => {
    const disk = new Disk()
    const held: (() => void)[] = []
    const node = await boot(b, {
      load: () => disk.load(),
      save: async (r) => { await new Promise<void>((resolve) => { held.push(resolve) }); await disk.save(r) },
    })
    node.engine.onBlockFinalized(() => swap(node.validators))
    const final = block(333)
    const [prepare, commit] = [await vote(b, 'prepare', final), await vote(b, 'commit', final)]
    void node.receive(await proposal(final))
    await settle()
    await finalize(node, final) // without b's own votes
    expect(node.votes()).toEqual([])
    expect(equal(node.engine.currentLeader, b)).toBe(true)

    for (let i = 0; i < 4; i++) { held.shift()?.(); await settle() }
    expect(node.sent).toEqual([prepare, commit]) // signed for the set that decided the block
  })

  it('does not lose the quorum for a view it was about to enter', async () => {
    const node = await boot(b)
    node.engine.onBlockFinalized(() => swap(node.validators))
    const final = block(333)
    const digest = await preparedDigest(null)
    const epoch = await new ValidatorSet(old).epoch()
    const requests = await Promise.all([a, c, d].map(async (from) => ({
      type: 'view-change', newView: 1n, sequence: 1n, prepared: null, from,
      signature: await mockSign(from)(await voteDigest({ phase: 'view-change', chainId: 1n, epoch, view: 1n, sequence: 1n, digest })),
    }) as const))
    await node.receive(await proposal(final))
    for (const from of [a, c]) await node.receive(await vote(from, 'prepare', final))
    await node.receive(await vote(a, 'commit', final))
    for (const msg of requests.slice(1)) await node.receive(msg)
    const last = await vote(c, 'commit', final)

    // The third request arrives while the block is being applied.
    const apply = StateMachine.prototype.applyBlock
    const spy = vi.spyOn(StateMachine.prototype, 'applyBlock').mockImplementation(async function (this: StateMachine, f) {
      void node.receive(requests[0])
      await settle()
      return apply.call(this, f)
    })
    try {
      await node.receive(last)
      await settle()
    } finally {
      spy.mockRestore()
    }
    expect(node.engine.currentView).toBe(1n)
    const announced = node.sent.find((m) => m.type === 'new-view')
    expect(announced?.type === 'new-view' && announced.viewChanges.length).toBe(3)
  })

  it('does not stop it from asking for the next view', async () => {
    const node = await boot(b, new Disk())
    node.timer.advance(10000) // it saves that it asks for view 1 ...
    swap(node.validators)
    await node.engine.seedFinalized(block(1, 7n)) // ... and is given a final block
    await settle()
    node.timer.advance(20000)
    await settle()
    expect(node.votes()).toEqual(['view-change'])
  })
})

describe('unsafeDiscardVotesAtHeight (raijin#78)', () => {
  const survivors = [c, b] // c leads view 0, as a did before
  /** b's record after it voted for X and asked for view 1, under the old set. */
  const halted = async () => {
    const disk = new Disk()
    const node = await boot(b, disk)
    await node.receive(await proposal(X))
    node.timer.advance(10000)
    await settle()
    expect(node.votes()).toEqual(['prepare', 'view-change'])
    return disk
  }

  it('drops votes made under another set, which then no longer applies', async () => {
    const disk = await halted()
    const stuck = await boot(b, disk, survivors)
    expect(stuck.engine.votesDiscarded).toBe(false)
    expect(equal(stuck.engine.currentLeader, a)).toBe(true)

    const node = await boot(b, disk, survivors, undefined, 1n)
    expect(node.engine.votesDiscarded).toBe(true)
    expect(equal(node.engine.currentLeader, c)).toBe(true)
    await node.receive(await proposal(Y, survivors))
    expect(node.votes()).toEqual(['prepare']) // it had voted for X
  })

  it('keeps votes made under the new set, so it is safe to restart with it', async () => {
    const disk = await halted()
    await (await boot(b, disk, survivors, undefined, 1n)).receive(await proposal(Y, survivors))
    const again = await boot(b, disk, survivors, undefined, 1n)
    expect(again.engine.votesDiscarded).toBe(false)
    await again.receive(await proposal(X, survivors))
    expect(again.votes()).toEqual([])
    await again.receive(await proposal(Y, survivors))
    expect(again.votes()).toEqual(['prepare'])
  })

  it('does nothing at another height', async () => {
    for (const height of [0n, 2n, 100n]) {
      const node = await boot(b, await halted(), survivors, undefined, height)
      expect(node.engine.votesDiscarded, `${height}`).toBe(false)
      expect(equal(node.engine.currentLeader, a), `${height}`).toBe(true)
    }
  })

  it('does nothing if the record says that height is final', async () => {
    const disk = new Disk()
    const before = await boot(b, disk, old, block(5, 1n))
    before.timer.advance(10000)
    await settle()
    expect(disk.record).not.toBeNull()
    const node = await boot(b, disk, survivors, undefined, 1n) // not told about block 1
    expect(node.engine.votesDiscarded).toBe(false)
  })

  it('does nothing without a record', async () => {
    const node = await boot(b, new Disk(), survivors, undefined, 1n)
    expect(node.engine.votesDiscarded).toBe(false)
  })

  it('has to be a bigint', async () => {
    await expect(boot(b, new Disk(), survivors, undefined, 1 as never)).rejects.toThrow(TypeError)
  })
})

describe('a final block given to a node that is still deciding that height (raijin#76)', () => {
  for (const [stage, voters] of [['pre-prepared', []], ['prepared', [a, c]]] as const) {
    it(`drops the ${stage} round`, async () => {
      const node = await boot(b)
      await node.receive(await proposal(X))
      for (const from of voters) await node.receive(await vote(from, 'prepare', X))
      await node.engine.seedFinalized(X)
      expect(node.engine.phase).toBe('idle')

      // The quorums for that round arrive late. They must not throw.
      for (const type of ['prepare', 'commit'] as const) {
        for (const from of [a, c, d]) await node.receive(await vote(from, type, X))
      }
      expect(node.engine.phase).toBe('idle')
    })
  }

  it('does not announce a proposal of its own that was still being saved', async () => {
    let written = () => {}
    const node = await boot(a, {
      load: async () => null,
      save: () => new Promise<void>((resolve) => { written = resolve }),
    })
    const proposing = node.engine.propose(X)
    await settle()
    expect(node.engine.phase).toBe('pre-prepared')
    await node.engine.seedFinalized(X)
    written()
    await proposing
    expect(node.sent).toEqual([])
    expect(node.engine.exportSyncState().prePrepare).toBeNull()
  })
})
