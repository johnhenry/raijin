/**
 * A validator over a durable store + checkpoint resumes from its last
 * committed height after a restart (issue #55), and takes no part in consensus
 * if the checkpoint and store disagree (see also needs-sync.test.ts).
 */

import { describe, it, expect } from 'vitest'
import {
  PersistentStateStore,
  MemoryKVBackend,
  equal,
  blockHash,
  encodeMessage,
  decodeMessage,
  type Block,
  type GenesisConfig,
} from '@johnhenry/raijin-core'
import { kvCheckpointStore, type CheckpointStore } from '@johnhenry/raijin-validator'
import { PartitionableNetwork } from '../src/network/partitionable-network.js'
import { RaijinTestNode } from '../src/nodes/raijin-test-node.js'
import { MockTimer, mockSign, mockVerifier, makeTestKey } from '../src/index.js'

const key = makeTestKey(1)
const funded = makeTestKey(50)
const genesis: GenesisConfig = { chainId: 1n, validators: [key], accounts: [{ address: funded, balance: 1000n }] }

function boot(
  disk: MemoryKVBackend,
  cpDisk: MemoryKVBackend,
  store: PersistentStateStore,
  withGenesis = true,
  checkpoint: CheckpointStore = kvCheckpointStore(cpDisk),
) {
  const net = new PartitionableNetwork()
  return new RaijinTestNode({
    id: 'solo',
    publicKey: key,
    sign: mockSign(key),
    verify: mockVerifier,
    transport: net.createTransport(key),
    timer: new MockTimer(),
    validators: [key],
    genesis: withGenesis ? genesis : undefined,
    store,
    checkpoint,
  })
}

async function mine(n: RaijinTestNode, nonce: bigint) {
  await n.submitTx(funded, key, 5n, nonce)
  expect(await n.proposeBlock()).not.toBeNull()
  for (let i = 0; i < 50 && (n.latestBlock?.header.number ?? 0n) < nonce + 1n; i++) {
    await new Promise((r) => setTimeout(r, 5))
  }
}

/** Up, but proposing nothing, although this single validator always leads. */
async function expectSilent(n: RaijinTestNode, reason: RegExp) {
  await n.node.ready()
  expect(n.node.needsSync).toBe(true)
  expect(n.node.needsSyncReason).toMatch(reason)
  n.start()
  await n.submitTx(funded, key, 5n, 1n)
  const before = n.latestBlock
  const root = await n.store.root()
  expect(n.node.consensus.isLeader).toBe(true)
  expect(await n.proposeBlock()).toBeNull()
  expect(n.node.consensus.running).toBe(false)
  expect(n.latestBlock).toBe(before)
  expect(equal(await n.store.root(), root)).toBe(true)
}

describe('validator persistence', () => {
  it('resumes at its last committed block after a restart and keeps building on it', async () => {
    const disk = new MemoryKVBackend()
    const cpDisk = new MemoryKVBackend()

    const first = boot(disk, cpDisk, await PersistentStateStore.open(disk))
    await first.node.ready()
    first.start()
    await Promise.resolve()
    await mine(first, 0n)
    await mine(first, 1n)
    expect(first.latestBlock!.header.number).toBe(2n)
    const tip = await blockHash(first.latestBlock!)
    const root = await first.store.root()
    first.stop()

    // "Process restart": brand-new objects over the same durable media.
    const second = boot(disk, cpDisk, await PersistentStateStore.open(disk))
    await second.node.ready()
    expect(second.latestBlock!.header.number).toBe(2n)
    expect(equal(await blockHash(second.latestBlock!), tip)).toBe(true)
    expect(equal(await second.store.root(), root)).toBe(true)
    expect((await second.node.stateMachine.getAccount(funded)).nonce).toBe(2n)

    second.start()
    await Promise.resolve()
    await mine(second, 2n)
    expect(second.latestBlock!.header.number).toBe(3n)
    expect(equal(second.latestBlock!.header.parentHash, tip)).toBe(true) // linked, not restarted from genesis
  })

  it('without a checkpoint the restarted node would restart from genesis numbering (control)', async () => {
    const disk = new MemoryKVBackend()
    const cpDisk = new MemoryKVBackend()
    const first = boot(disk, cpDisk, await PersistentStateStore.open(disk))
    await first.node.ready(); first.start(); await Promise.resolve()
    await mine(first, 0n)
    first.stop()
    const fresh = boot(disk, new MemoryKVBackend() /* empty checkpoint */, await PersistentStateStore.open(disk))
    await fresh.node.ready()
    expect(fresh.latestBlock).toBeNull()
  })

  it('still loads a checkpoint written before votes were part of it', async () => {
    const disk = new MemoryKVBackend()
    const cpDisk = new MemoryKVBackend()
    const first = boot(disk, cpDisk, await PersistentStateStore.open(disk))
    await first.node.ready()
    first.start()
    await mine(first, 0n)
    first.stop()
    await kvCheckpointStore(cpDisk).save(encodeMessage({ latestBlock: first.latestBlock, view: 0n }))

    const second = boot(disk, cpDisk, await PersistentStateStore.open(disk))
    await second.node.ready()
    second.start()
    await mine(second, 1n)
    expect(second.latestBlock!.header.number).toBe(2n)
  })

  it('does not run on a checkpoint that disagrees with the state store', async () => {
    const disk = new MemoryKVBackend()
    const cpDisk = new MemoryKVBackend()
    const first = boot(disk, cpDisk, await PersistentStateStore.open(disk))
    await first.node.ready(); first.start(); await Promise.resolve()
    await mine(first, 0n)
    first.stop()

    // Store from a different history (here: genesis only) + this checkpoint.
    const other = new MemoryKVBackend()
    const mismatched = boot(other, cpDisk, await PersistentStateStore.open(other))
    const saved = await kvCheckpointStore(cpDisk).load()
    await expectSilent(mismatched, /checkpoint \(block 1\) does not match/)
    expect(await kvCheckpointStore(cpDisk).load()).toEqual(saved) // votes included
  })

  it('refuses such a checkpoint if the store could not be synced', async () => {
    const disk = new MemoryKVBackend()
    const cpDisk = new MemoryKVBackend()
    const first = boot(disk, cpDisk, await PersistentStateStore.open(disk))
    await first.node.ready(); first.start(); await Promise.resolve()
    await mine(first, 0n)
    first.stop()

    const store = await PersistentStateStore.open(new MemoryKVBackend())
    Object.defineProperty(store, 'importData', { value: undefined })
    const mismatched = boot(disk, cpDisk, store)
    await expect(mismatched.node.ready()).rejects.toThrow(/checkpoint .*does not match the state store/)
  })

  it('does not run on a store that is ahead of a checkpoint with no final block (crash while block 1 was being saved, #75)', async () => {
    const disk = new MemoryKVBackend()
    const cpDisk = new MemoryKVBackend()
    // Keep every record the node writes, to restart from the one before block 1's.
    const inner = kvCheckpointStore(cpDisk)
    const written: Uint8Array[] = []
    const recording: CheckpointStore = {
      load: () => inner.load(),
      save: async (record) => { written.push(record); await inner.save(record) },
    }
    const first = boot(disk, cpDisk, await PersistentStateStore.open(disk), true, recording)
    await first.node.ready(); first.start(); await Promise.resolve()
    await mine(first, 0n)
    first.stop()
    expect(first.latestBlock!.header.number).toBe(1n)

    // The last record written while there was still no final block: votes only.
    const beforeBlock1 = written.findLast((r) => decodeMessage<{ latestBlock: Block | null }>(r).latestBlock === null)
    expect(beforeBlock1).toBeDefined()
    const crashedCp = new MemoryKVBackend()
    await kvCheckpointStore(crashedCp).save(beforeBlock1!)

    // Store holds block 1, checkpoint does not.
    const second = boot(disk, crashedCp, await PersistentStateStore.open(disk))
    await expectSilent(second, /checkpoint \(no final block yet\) does not match/)
  })

  it('works without genesis (legacy mode) too', async () => {
    const disk = new MemoryKVBackend()
    const cpDisk = new MemoryKVBackend()
    const s1 = await PersistentStateStore.open(disk)
    const first = boot(disk, cpDisk, s1, false)
    await first.node.ready(); first.start(); await Promise.resolve()
    await first.fund(funded, 1000n)
    await mine(first, 0n)
    first.stop()
    const second = boot(disk, cpDisk, await PersistentStateStore.open(disk), false)
    await second.node.ready()
    expect(second.latestBlock!.header.number).toBe(1n)
  })
})
