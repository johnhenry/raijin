/**
 * Two finalized blocks at one height, with four honest validators and never
 * more than one of them down at a time (raijin#69, part 1).
 *
 * A validator that forgets its votes in a restart votes again in the same
 * view, for another block. With a `checkpoint` it remembers them.
 */
import { it, expect } from 'vitest'
import { TestOrchestrator } from '../src/orchestrator.js'
import { RaijinTestNode } from '../src/nodes/raijin-test-node.js'
import { NoForkChecker } from '../src/checkers/no-fork.js'
import { mockSign, mockVerifier } from '../../consensus/test/helpers.js'
import { toHex, MemoryKVBackend } from '@johnhenry/raijin-core'
import { kvCheckpointStore } from '@johnhenry/raijin-validator'

const run = async (restarting: string[]) => {
  const orch = new TestOrchestrator()
  const ids = ['a', 'b', 'c', 'd']
  const disks = new Map(ids.map((id) => [id, kvCheckpointStore(new MemoryKVBackend())]))
  for (const id of ids) orch.addNode(id, { checkpoint: disks.get(id) })
  orch.startAll()
  const [a, b, c, d] = ids.map((id) => orch.getKey(id))
  for (const key of [a, b, c, d]) await orch.fundAccount(key, 1000n)

  /** Same identity, store and checkpoint, nothing else kept. */
  const restart = async (id: string) => {
    const old = orch.nodes.get(id)!
    expect(old.finalizedBlocks.length, `${id} has finalized nothing`).toBe(0)
    orch.crashNode(id)
    const node = new RaijinTestNode({
      id,
      publicKey: old.publicKey,
      sign: mockSign(old.publicKey),
      verify: mockVerifier,
      transport: orch.network.reconnect(old.publicKey),
      timer: orch.timer,
      validators: [a, b, c, d],
      store: old.store,
      checkpoint: disks.get(id),
    })
    orch.nodes.set(id, node)
    await node.node.ready()
    node.start()
  }

  // a proposes X. d hears nothing of it for a minute.
  for (const from of [a, b, c]) orch.network.addDelay(from, d, 60000)
  await orch.nodes.get('a')!.submitTx(a, b, 50n, orch.nextNonce(a))
  await orch.nodes.get('a')!.proposeBlock()

  // b's COMMIT is slow too: b finalizes X, a and c only voted for it.
  const delivered = () => orch.network.deliveryLog.some((m) => m.type === 'pre-prepare' && m.to === toHex(b))
  while (!delivered()) await orch.network.deliver()
  for (const to of [a, c]) orch.network.addDelay(b, to, 60000)
  while (await orch.network.deliver()) { /* everything that is not delayed */ }
  expect(ids.map((id) => orch.nodes.get(id)!.finalizedBlocks.length)).toEqual([0, 1, 0, 0])

  for (const id of restarting) await restart(id)

  // The leader proposes again. It has forgotten X; d never heard of it.
  orch.network.resetFaults()
  for (const from of [b]) for (const to of [a, c, d]) orch.network.addDelay(from, to, 60000)
  await orch.nodes.get('a')!.submitTx(c, d, 7n, 0n).catch(() => {})
  await orch.nodes.get('a')!.proposeBlock().catch(() => {})
  while (await orch.network.deliver()) { /* likewise */ }
  return { orch, ids }
}

it('one restart cannot fork the chain', async () => {
  const { orch } = await run(['a'])
  const result = await orch.check(new NoForkChecker())
  expect(result.passed, `${result.message} ${result.details ?? ''}`).toBe(true)
})

it('two validators restarting one after the other cannot fork the chain', async () => {
  const { orch } = await run(['a', 'c'])
  const result = await orch.check(new NoForkChecker())
  expect(result.passed, `${result.message} ${result.details ?? ''}`).toBe(true)
})

it('after the restarts, the others finish the block that b finalized', async () => {
  const { orch, ids } = await run(['a', 'c'])
  orch.network.resetFaults()
  const first = (id: string) => orch.nodes.get(id)!.finalizedBlocks[0]
  const done = () => ids.every((id) => first(id))
  // Not in view 1: b leads it, and has nothing left to decide at this height.
  for (let views = 0; views < 6 && !done(); views++) {
    orch.timer.advance(20000)
    for (let quiet = 0; quiet < 25;) {
      if (await orch.network.deliver()) quiet = 0
      else quiet++
      await new Promise((r) => setTimeout(r, 2))
    }
  }
  for (const id of ids) expect(first(id)?.header.txRoot, id).toEqual(first('b').header.txRoot)
})
