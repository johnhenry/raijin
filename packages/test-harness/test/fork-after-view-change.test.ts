/**
 * Two finalized blocks at one height, with four honest validators and no lost
 * messages: every message is delivered, some of them late (raijin#68).
 *
 * Both halves of the fix are needed, and each test below fails without one:
 *  - a validator that asked to leave a view no longer votes in it;
 *  - VIEW-CHANGE carries the sender's prepared certificate, and the new leader
 *    has to re-propose the block it names.
 */
import { it, expect } from 'vitest'
import { TestOrchestrator } from '../src/orchestrator.js'
import { NoForkChecker } from '../src/checkers/no-fork.js'

/** No fork, and not merely because nothing was finalized. */
async function expectAgreement(orch: TestOrchestrator, height: bigint) {
  const result = await orch.check(new NoForkChecker())
  expect(result.passed, `${result.message} ${result.details ?? ''}`).toBe(true)
  for (const [id, node] of orch.nodes) {
    expect(node.latestBlock?.header.number, `node ${id}`).toBe(height)
  }
}

it('slow links never make honest validators finalize two blocks at one height', async () => {
  const orch = new TestOrchestrator()
  for (const id of ['a', 'b', 'c', 'd']) orch.addNode(id)
  orch.startAll()
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((id) => orch.getKey(id))
  for (const key of [a, b, c, d]) await orch.fundAccount(key, 1000n)
  const slow = (from: Uint8Array[], to: Uint8Array[], ms: number) => {
    for (const x of from) for (const y of to) orch.network.addDelay(x, y, ms)
  }

  // 5s: a proposes. b gets it at once, c and d six seconds later.
  await orch.advanceTime(5000)
  await orch.nodes.get('a')!.submitTx(a, b, 50n, orch.nextNonce(a))
  await orch.drainFully()
  slow([a], [c, d], 6000)
  await orch.nodes.get('a')!.proposeBlock()
  slow([a], [c, d], 30000)
  await orch.drainFully()

  // 10s: c and d have heard nothing, time out and ask for view 1. That takes
  // five seconds to reach a and b, or they would join them at once (raijin#74).
  slow([c, d], [a, b], 5000)
  await orch.advanceTime(5000)
  orch.network.removeDelay(c, a)
  orch.network.removeDelay(d, a)
  slow([c, d], [b], 30000)

  // 11s: the proposal arrives. If c and d still voted for it, a would finalize
  // a block that nobody in view 1 has heard of.
  await orch.advanceTime(1000)

  // 15s: b times out too. View 1 begins, and b leads it with its own block.
  await orch.advanceTime(4000)
  orch.network.resetFaults()
  expect(orch.nodes.get('b')!.node.consensus.currentView).toBe(1n)
  await orch.nodes.get('b')!.submitTx(c, d, 7n, orch.nextNonce(c))
  await orch.nodes.get('b')!.proposeBlock()
  await orch.drainFully()

  // Let every delayed message land before judging.
  orch.network.advanceTime(60000)
  await orch.drainFully()
  expect(orch.network.pending, 'nothing was lost').toBe(0)

  await expectAgreement(orch, 1n)
})

it('a block only one validator finalized is carried into the next view by a leader that never prepared it', async () => {
  const orch = new TestOrchestrator()
  for (const id of ['a', 'b', 'c', 'd']) orch.addNode(id)
  orch.startAll()
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((id) => orch.getKey(id))
  for (const key of [a, b, c, d]) await orch.fundAccount(key, 1000n)
  const slow = (from: Uint8Array[], to: Uint8Array[], ms: number) => {
    for (const x of from) for (const y of to) orch.network.addDelay(x, y, ms)
  }

  // Everyone gets a's proposal in time and votes for it. But b does not hear c
  // and d, and nobody hears a's COMMIT: a finalizes, c and d prepared, b has
  // no quorum of anything.
  await orch.nodes.get('a')!.submitTx(a, b, 50n, orch.nextNonce(a))
  await orch.drainFully()
  slow([c, d], [b], 30000)
  await orch.nodes.get('a')!.proposeBlock()
  slow([a], [b, c, d], 30000)
  await orch.drainFully()
  const finalized = () => [...orch.nodes.values()].map((n) => n.finalizedBlocks.length)
  expect(finalized()).toEqual([1, 0, 0, 0])
  const [blockX] = orch.nodes.get('a')!.finalizedBlocks

  // All time out, and b leads view 1.
  orch.network.resetFaults()
  await orch.advanceTime(10000)
  for (const [id, node] of orch.nodes) expect(node.node.consensus.currentView, id).toBe(1n)

  await orch.nodes.get('b')!.submitTx(c, d, 7n, orch.nextNonce(c))
  await orch.nodes.get('b')!.proposeBlock()
  await orch.drainFully()
  orch.network.advanceTime(60000)
  await orch.drainFully()
  expect(orch.network.pending, 'nothing was lost').toBe(0)

  // Block 1 is a's, everywhere; what b had to say went into block 2.
  await expectAgreement(orch, 2n)
  for (const [id, node] of orch.nodes) {
    expect(node.finalizedBlocks[0].header.txRoot, id).toEqual(blockX.header.txRoot)
  }
})
