/**
 * A validator that crashed after a block reached its state store but before
 * the checkpoint was written keeps its votes, and takes no part in consensus
 * until a sync has made the two agree again (raijin#75).
 */
import { describe, it, expect } from 'vitest'
import {
  MemoryKVBackend,
  blockHash,
  decodeMessage,
  toHex,
  type Block,
} from '@johnhenry/raijin-core'
import { kvCheckpointStore, type CheckpointStore } from '@johnhenry/raijin-validator'
import { TestOrchestrator } from '../src/orchestrator.js'
import { RaijinTestNode } from '../src/nodes/raijin-test-node.js'
import { NoForkChecker } from '../src/checkers/no-fork.js'
import { mockSign, mockVerifier } from '../../consensus/test/helpers.js'

const IDS = ['a', 'b', 'c', 'd']

interface CheckpointRecord { latestBlock: Block | null; votes: Uint8Array | null }

/** A checkpoint that keeps every record written to it. */
class RecordingCheckpoint implements CheckpointStore {
  records: Uint8Array[] = []
  load = async () => this.records.at(-1) ?? null
  save = async (record: Uint8Array) => { this.records.push(record) }
  /** Lose everything after the last record whose tip is block `number`. */
  rewindTo(number: bigint): void {
    const last = this.records.findLastIndex((r) => decodeMessage<CheckpointRecord>(r).latestBlock?.header.number === number)
    expect(last).toBeGreaterThanOrEqual(0)
    this.records.length = last + 1
  }
  get last(): CheckpointRecord { return decodeMessage<CheckpointRecord>(this.records.at(-1)!) }
}

async function cluster() {
  const orch = new TestOrchestrator()
  const checkpoint = new RecordingCheckpoint() // d's
  for (const id of IDS) {
    orch.addNode(id, { checkpoint: id === 'd' ? checkpoint : kvCheckpointStore(new MemoryKVBackend()) })
  }
  orch.startAll()
  for (const id of IDS) await orch.fundAccount(orch.getKey(id), 1000n)
  const node = (id: string) => orch.nodes.get(id)!
  const height = (id: string) => node(id).latestBlock?.header.number ?? 0n

  /** Same identity, state store and checkpoint, nothing else kept. */
  const restart = async (id: string) => {
    const { publicKey, store } = node(id)
    const next = new RaijinTestNode({
      id,
      publicKey,
      sign: mockSign(publicKey),
      verify: mockVerifier,
      transport: orch.network.reconnect(publicKey),
      timer: orch.timer,
      validators: IDS.map((i) => orch.getKey(i)),
      store,
      checkpoint,
    })
    orch.nodes.set(id, next)
    await next.node.ready()
    next.start()
    return next
  }
  const sentBy = (id: string) =>
    orch.network.deliveryLog.filter((m) => m.from === toHex(orch.getKey(id)) && m.type !== 'tx-gossip').length
  const noFork = async () => {
    const result = await orch.check(new NoForkChecker())
    expect(result.passed, `${result.message} ${result.details ?? ''}`).toBe(true)
  }
  return { orch, checkpoint, node, height, restart, sentBy, noFork }
}

/** d holds block 2 in its store; its checkpoint still says block 1. */
async function crashedBetweenWrites() {
  const c = await cluster()
  expect(await c.orch.produceBlock()).toBe(true)
  expect(await c.orch.produceBlock()).toBe(true)
  expect(c.height('d')).toBe(2n)
  c.orch.crashNode('d')
  c.checkpoint.rewindTo(1n)
  return c
}

describe('a crash between the state store and checkpoint writes', () => {
  it('leaves the validator silent, with its votes, until it has synced', async () => {
    const { orch, checkpoint, node, height, restart, sentBy, noFork } = await crashedBetweenWrites()
    const saved = checkpoint.records.length
    const { votes } = checkpoint.last
    expect(votes).not.toBeNull()

    const d = await restart('d')
    expect(d.node.needsSync).toBe(true)
    expect(d.node.needsSyncReason).toMatch(/checkpoint \(block 1\) does not match the state store/)
    expect(d.latestBlock!.header.number).toBe(1n)

    // a and b need a third vote for block 3 now, and d must not give it.
    orch.crashNode('c')
    const before = sentBy('d')
    expect(await orch.produceBlock()).toBe(true)
    expect(sentBy('d')).toBe(before)
    expect(IDS.map(height)).toEqual([2n, 2n, 2n, 1n])
    await expect(d.node.exportSyncState()).rejects.toThrow(/does not match the state store/)
    expect(checkpoint.records.length).toBe(saved) // the votes are still there

    // Level again: it joins the round in flight, and that completes block 3.
    await d.syncFrom(node('a'))
    expect(d.node.needsSync).toBe(false)
    expect(d.node.needsSyncReason).toBeNull()
    await orch.drainFully()
    expect(['a', 'b', 'd'].map(height)).toEqual([3n, 3n, 3n])
    expect(toHex(await d.store.root())).toBe(toHex(await node('a').store.root()))
    await noFork()
  })

  it('does not lose a block that only this validator finalized', async () => {
    const { orch, checkpoint, node, height, restart, noFork } = await cluster()
    expect(await orch.produceBlock()).toBe(true)
    orch.crashNode('c') // from here on every vote counts

    // Block 2. b's votes reach d late, so d commits last; and d's COMMIT never
    // leaves, so d alone sees a quorum of them.
    const [a, b, , dKey] = IDS.map((id) => orch.getKey(id))
    orch.network.addDelay(b, dKey, 1_000)
    await node('a').submitTx(a, b, 1n, orch.nextNonce(a))
    await node('a').proposeBlock()
    await orch.drainFully()
    expect([height('a'), height('b'), height('d')]).toEqual([1n, 1n, 1n])
    for (const to of [a, b]) orch.network.addDelay(dKey, to, 600_000)
    orch.network.advanceTime(1_000)
    await orch.drainFully()
    expect([height('a'), height('b'), height('d')]).toEqual([1n, 1n, 2n])
    const finalized = toHex(await blockHash(node('d').latestBlock!))

    orch.crashNode('d')
    orch.network.resetFaults()
    checkpoint.rewindTo(1n)
    const d = await restart('d')
    expect(d.node.needsSync).toBe(true)

    // The peers are where the checkpoint is, one block behind the store.
    await d.syncFrom(node('a'))
    expect(d.node.needsSync).toBe(false)
    await orch.drainFully()
    expect([height('a'), height('b'), height('d')]).toEqual([2n, 2n, 2n])
    for (const id of ['a', 'b', 'd']) expect(toHex(await blockHash(node(id).latestBlock!)), id).toBe(finalized)
    await noFork()
  })

  it('refuses a sync that would not make them agree, and can try again', async () => {
    const { node, restart } = await crashedBetweenWrites()
    const block1 = node('a').finalizedBlocks[0]
    const d = await restart('d')
    const good = await node('a').node.exportSyncState()
    const root = toHex(await d.store.root())

    const otherBlock1 = { ...block1, header: { ...block1.header, timestamp: block1.header.timestamp + 1 } }
    const storeData = new Map([...good.storeData].slice(1))
    for (const [bad, why] of [
      [{ ...good, latestBlock: null }, /behind this node's checkpoint/],
      [{ ...good, latestBlock: otherBlock1 }, /different block 1/],
      [{ ...good, latestBlock: block1 }, /does not match its latest block/],
      [{ ...good, storeData }, /does not match its latest block/],
    ] as const) {
      await expect(d.node.importSyncState(bad)).rejects.toThrow(why)
      expect(d.node.needsSync).toBe(true)
      expect(d.node.consensus.running).toBe(false)
      expect(toHex(await d.store.root())).toBe(root)
    }

    await d.node.importSyncState(good)
    expect(d.node.needsSync).toBe(false)
    expect(d.node.consensus.running).toBe(true)
  })
})

it('a restart right after importSyncState resumes from the imported block', async () => {
  const { orch, checkpoint, node, restart } = await cluster()
  orch.crashNode('d')
  expect(await orch.produceBlock()).toBe(true)
  expect(await orch.produceBlock()).toBe(true)
  checkpoint.records.length = 0

  const d = await restart('d')
  await d.syncFrom(node('a'))
  orch.crashNode('d') // before any vote or final block of its own
  const again = await restart('d')
  expect(again.node.needsSync).toBe(false)
  expect(again.latestBlock?.header.number).toBe(2n)
  expect(toHex(await again.store.root())).toBe(toHex(await node('a').store.root()))
})
