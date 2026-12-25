/**
 * `advanceTime` and `drainFully` must wait for the engines, however long
 * their hashing and signing takes (raijin#85): on a busy machine
 * `crypto.subtle` can be slower than any fixed number of event-loop turns.
 */

import { afterEach, beforeEach, expect, it } from 'vitest'

const subtle = globalThis.crypto.subtle
const METHODS = ['digest', 'sign', 'verify', 'importKey'] as const
const originals = METHODS.map((name) => subtle[name])

beforeEach(() => {
  for (const [i, name] of METHODS.entries()) {
    const original = originals[i] as (...args: unknown[]) => Promise<unknown>
    Object.defineProperty(subtle, name, {
      configurable: true,
      writable: true,
      value: async (...args: unknown[]) => {
        const result = await original.apply(subtle, args)
        await new Promise((r) => setTimeout(r, 10))
        return result
      },
    })
  }
})

afterEach(() => {
  METHODS.forEach((name, i) => {
    Object.defineProperty(subtle, name, { configurable: true, writable: true, value: originals[i] })
  })
})

it('a view change completes within advanceTime although crypto is slow', async () => {
  // Imported here, so that the harness counts the slow calls.
  const { TestOrchestrator } = await import('../src/orchestrator.js')
  const orch = new TestOrchestrator()
  for (const id of ['a', 'b', 'c', 'd']) orch.addNode(id)
  orch.startAll()
  const crashed = orch.findLeader()!
  orch.crashNode(crashed)

  await orch.advanceTime(11_000)

  expect(orch.findLeader()).not.toBeNull()
  expect(orch.findLeader()).not.toBe(crashed)
  for (const [id, node] of orch.runningNodes()) {
    expect(node.node.consensus.currentView, id).toBe(1n)
  }
})
