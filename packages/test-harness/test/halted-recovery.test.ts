/**
 * A chain that has halted because more than `f` validators are gone for good,
 * restarted without them (raijin#78). These follow "Recovering a halted chain"
 * in the validator README, and show what goes wrong when its check is skipped.
 */
import { describe, it, expect } from 'vitest'
import {
  InMemoryStateStore, MemoryKVBackend, applyGenesisState, blockHash, decodeMessage, encodeMessage, toHex,
  type Block, type GenesisConfig, type StateStore,
} from '@johnhenry/raijin-core'
import { ValidatorNode, kvCheckpointStore, type CheckpointStore } from '@johnhenry/raijin-validator'
import type { ConsensusMessage } from '@johnhenry/raijin-consensus'
import { RaijinTestNode } from '../src/nodes/raijin-test-node.js'
import { PartitionableNetwork } from '../src/network/partitionable-network.js'
import { MockTimer, mockSign, mockVerifier, makeTestKey } from '../../consensus/test/helpers.js'

type Id = 'a' | 'b' | 'c' | 'd'
const ALL: Id[] = ['a', 'b', 'c', 'd']
const keyOf = (id: Id) => makeTestKey(ALL.indexOf(id) + 1)
const VIEW_TIMEOUT = 10_000

const genesis: GenesisConfig = {
  chainId: 1n,
  timestamp: 0,
  validators: ALL.map(keyOf),
  accounts: [{ address: keyOf('a'), balance: 1000n }],
}

interface Options { validators?: Id[]; unsafeDiscardVotesAtHeight?: bigint }

/** Four machines, each with a disk that outlives its process. */
class Chain {
  readonly network = new PartitionableNetwork()
  readonly timer = new MockTimer()
  readonly nodes = new Map<Id, RaijinTestNode>()
  /** Whether a broadcast is lost on the way. */
  lost: (from: Id, msg: ConsensusMessage) => boolean = () => false
  readonly #disks = new Map<Id, { store: StateStore; checkpoint: CheckpointStore }>()
  #nonce = 0n

  constructor(readonly useGenesis = false) {}

  async boot(id: Id, { validators = ALL, unsafeDiscardVotesAtHeight }: Options = {}): Promise<RaijinTestNode> {
    let disk = this.#disks.get(id)
    if (!disk) {
      disk = { store: new InMemoryStateStore(), checkpoint: kvCheckpointStore(new MemoryKVBackend()) }
      if (!this.useGenesis) await applyGenesisState(disk.store, genesis)
      this.#disks.set(id, disk)
    }
    const wire = this.network.reconnect(keyOf(id))
    const node = new RaijinTestNode({
      id,
      publicKey: keyOf(id),
      sign: mockSign(keyOf(id)),
      verify: mockVerifier,
      transport: {
        broadcast: (msg) => { if (!this.lost(id, msg)) wire.broadcast(msg) },
        send: (to, msg) => wire.send(to, msg),
        onMessage: (handler) => wire.onMessage(handler),
      },
      timer: this.timer,
      viewTimeout: VIEW_TIMEOUT,
      validators: validators.map(keyOf),
      genesis: this.useGenesis ? genesis : undefined,
      unsafeDiscardVotesAtHeight,
      ...disk,
    })
    await node.node.ready()
    this.nodes.set(id, node)
    node.start()
    return node
  }

  kill(id: Id): void {
    this.nodes.get(id)!.crash()
    this.network.disconnect(keyOf(id))
  }

  async settle(): Promise<void> {
    for (let quiet = 0; quiet < 6;) {
      quiet = (await this.network.drainAll()) ? 0 : quiet + 1
      await new Promise((r) => setTimeout(r, 1))
    }
  }

  async wait(ms: number): Promise<void> {
    this.timer.advance(ms)
    this.network.advanceTime(ms)
    await this.settle()
  }

  /** The leader among `ids` proposes a transfer of `amount`. */
  async propose(ids: Id[], amount = 1n): Promise<void> {
    const leader = ids.map((id) => this.nodes.get(id)!).find((n) => n.node.consensus.isLeader)
    if (!leader) return
    await leader.submitTx(keyOf('a'), keyOf('b'), amount, this.#nonce).catch(() => {}) // already pending
    await leader.proposeBlock().catch(() => {}) // busy, or leaving the view
    await this.settle()
  }

  /** The next block spends the next nonce. */
  nextBlock(): void { this.#nonce++ }

  height(id: Id): bigint { return this.nodes.get(id)!.latestBlock?.header.number ?? 0n }
  heights(ids: Id[]): bigint[] { return ids.map((id) => this.height(id)) }
  async tip(id: Id): Promise<string> { return toHex(await blockHash(this.nodes.get(id)!.latestBlock!)) }

  /** The README's check: the block a node has seen prepared at `height`. */
  preparedAt(id: Id, height: bigint): Block | null {
    const { prepared } = this.nodes.get(id)!.node.consensus.exportSyncState()
    return prepared?.block.header.number === height ? prepared.block : null
  }
}

/** All four finalize block 1. */
async function running(useGenesis = false): Promise<Chain> {
  const chain = new Chain(useGenesis)
  for (const id of ALL) await chain.boot(id)
  await chain.propose(ALL)
  chain.nextBlock()
  expect(chain.heights(ALL)).toEqual([1n, 1n, 1n, 1n])
  return chain
}

/** c and d are gone for good. a and b have asked for later views meanwhile. */
async function halted(useGenesis = false): Promise<Chain> {
  const chain = await running(useGenesis)
  chain.kill('c')
  chain.kill('d')
  await chain.propose(['a', 'b'])
  for (let i = 0; i < 4; i++) await chain.wait(60_000)
  expect(chain.heights(['a', 'b'])).toEqual([1n, 1n])
  return chain
}

async function restart(chain: Chain, options: Options): Promise<void> {
  for (const id of ['a', 'b'] as const) chain.kill(id)
  for (const id of ['b', 'a'] as const) await chain.boot(id, options) // the leader of view 0 last
}

/**
 * Everyone prepares block 2, but only c, which is then lost together with d,
 * sees enough COMMITs to finalize it.
 */
async function lostWithBlock2(): Promise<{ chain: Chain; block2: string }> {
  const chain = await running()
  chain.kill('d')
  chain.lost = (from, msg) => from === 'c' && msg.type === 'commit'
  await chain.propose(['a', 'b', 'c'])
  expect(chain.heights(['a', 'b', 'c'])).toEqual([1n, 1n, 2n])
  const block2 = await chain.tip('c')
  chain.kill('c')
  return { chain, block2 }
}

const REMOVED: Options = { validators: ['a', 'b'], unsafeDiscardVotesAtHeight: 2n }

describe('recovering a halted chain (raijin#78)', () => {
  it('is not possible by removing the validators alone', async () => {
    const chain = await halted()
    await restart(chain, { validators: ['a', 'b'] })
    for (let i = 0; i < 4; i++) {
      await chain.propose(['a', 'b'])
      await chain.wait(60_000)
    }
    expect(chain.heights(['a', 'b'])).toEqual([1n, 1n])
    expect(chain.nodes.get('a')!.node.consensus.votesDiscarded).toBe(false)
  })

  for (const useGenesis of [false, true]) {
    it(`goes on after the last final block, ${useGenesis ? 'with' : 'without'} a genesis`, async () => {
      const chain = await halted(useGenesis)
      const block1 = await chain.tip('a')
      expect(chain.preparedAt('a', 2n)).toBeNull()
      expect(chain.preparedAt('b', 2n)).toBeNull()

      await restart(chain, REMOVED)
      for (const id of ['a', 'b'] as const) {
        expect(chain.nodes.get(id)!.node.consensus.votesDiscarded).toBe(true)
        expect(await chain.tip(id)).toBe(block1)
      }
      for (const height of [2n, 3n]) {
        await chain.propose(['a', 'b'])
        chain.nextBlock()
        expect(chain.heights(['a', 'b'])).toEqual([height, height])
        expect(await chain.tip('a')).toBe(await chain.tip('b'))
      }

      // Left in place it does nothing more, and the new set stays.
      await restart(chain, REMOVED)
      expect(chain.nodes.get('a')!.node.consensus.votesDiscarded).toBe(false)
      await chain.propose(['a', 'b'])
      expect(chain.heights(['a', 'b'])).toEqual([4n, 4n])
    })
  }

  it('forks from a removed validator that finalized the block, if nobody checks', async () => {
    const { chain, block2 } = await lostWithBlock2()
    expect(chain.preparedAt('a', 2n)).not.toBeNull() // the warning sign
    await restart(chain, REMOVED)
    await chain.propose(['a', 'b'], 7n)
    expect(chain.heights(['a', 'b'])).toEqual([2n, 2n])
    expect(await chain.tip('a')).not.toBe(block2)
  })

  it('does not, if the block that was prepared is proposed again', async () => {
    const { chain, block2 } = await lostWithBlock2()
    const prepared = chain.preparedAt('a', 2n)!
    const kept = decodeMessage<Block>(encodeMessage(prepared)) // written down by the operator
    await restart(chain, REMOVED)
    await chain.nodes.get('a')!.node.consensus.propose(kept)
    await chain.settle()
    expect(chain.heights(['a', 'b'])).toEqual([2n, 2n])
    expect(await chain.tip('a')).toBe(block2)
    expect(await chain.tip('b')).toBe(block2)
  })

  it('finds that block only once every node has stopped, if its votes were still on the way', async () => {
    const chain = await running()
    chain.kill('c')
    // What d sends takes a while, and its COMMIT is lost.
    for (const to of ['a', 'b'] as const) chain.network.addDelay(keyOf('d'), keyOf(to), 5_000)
    chain.lost = (from, msg) => from === 'd' && msg.type === 'commit'
    await chain.propose(['a', 'b', 'd'])
    expect(chain.heights(['a', 'b', 'd'])).toEqual([1n, 1n, 1n])
    expect([chain.preparedAt('a', 2n), chain.preparedAt('b', 2n)]).toEqual([null, null]) // too early to look

    chain.network.advanceTime(5_000)
    await chain.settle()
    expect(chain.heights(['a', 'b', 'd'])).toEqual([1n, 1n, 2n])
    for (const id of ['a', 'b', 'd'] as const) chain.nodes.get(id)!.stop()
    const prepared = chain.preparedAt('a', 2n)!
    chain.kill('d')
    await restart(chain, REMOVED)
    await chain.nodes.get('a')!.node.consensus.propose(decodeMessage<Block>(encodeMessage(prepared)))
    await chain.settle()
    expect(await chain.tip('a')).toBe(await chain.tip('d'))
    expect(await chain.tip('b')).toBe(await chain.tip('d'))
  })

  it('needs the option before validators may differ from the genesis', async () => {
    const node = (over: object) => new ValidatorNode({
      chainId: 1n,
      identity: { publicKey: keyOf('a'), sign: mockSign(keyOf('a')), verify: mockVerifier },
      transport: new PartitionableNetwork().createTransport(keyOf('a')),
      timer: new MockTimer(),
      store: new InMemoryStateStore(),
      genesis,
      validators: [keyOf('a')],
      ...over,
    })
    expect(() => node({})).toThrow(/disagrees with `genesis.validators`/)
    // null, as from a JSON config, is no option either
    expect(() => node({ unsafeDiscardVotesAtHeight: null })).toThrow(/disagrees with `genesis.validators`/)
    const replaced = node({ unsafeDiscardVotesAtHeight: 2n })
    await replaced.ready()
    expect(replaced.genesis!.validators.length).toBe(4)
  })
})
