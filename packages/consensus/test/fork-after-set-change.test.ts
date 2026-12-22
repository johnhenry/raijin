/**
 * Two finalized blocks at one height, with honest validators, no restarts and
 * no lost messages, when the validator set changes while a block is being
 * decided (raijin#69, part 2).
 *
 * A certificate is signed under the old set and means nothing to the new one,
 * so the change has to wait until the block is final.
 */
import { it, expect } from 'vitest'
import { StateMachine, InMemoryStateStore, type Block } from '@johnhenry/raijin-core'
import { PBFTConsensus, ValidatorSet } from '../src/index.js'
import { DeterministicNetwork, MockTimer, mockVerifier, mockSign, makeTestKey, EMPTY_TX_ROOT } from './helpers.js'

async function run(change: boolean) {
  const network = new DeterministicNetwork()
  const timer = new MockTimer()
  const names = ['a', 'b', 'c', 'd', 'e'] as const
  const key = Object.fromEntries(names.map((n, i) => [n, makeTestKey(i + 1)])) as Record<string, Uint8Array>
  const late: (() => void)[] = []
  let slow = true

  const nodes = Object.fromEntries(names.map((name) => {
    const wire = network.createTransport(key[name])
    const validators = new ValidatorSet([key.a, key.b, key.c, key.d])
    const final: string[] = []
    const engine = new PBFTConsensus({
      identity: key[name],
      chainId: 1n,
      validators,
      transport: {
        ...wire,
        // While `slow`, c hears nothing in time, and only d hears COMMITs
        broadcast: (msg) => {
          for (const to of names) {
            if (to === name) continue
            const deliver = () => wire.send(key[to], msg)
            if (slow && (to === 'c' || (msg.type === 'commit' && to !== 'd'))) late.push(deliver)
            else deliver()
          }
        },
      },
      timer,
      stateMachine: new StateMachine(new InMemoryStateStore(), mockVerifier, { chainId: 1n } as never),
      sign: mockSign(key[name]),
      verify: mockVerifier,
      blockTime: 2000,
      viewTimeout: 10000,
    })
    engine.onBlockFinalized((block) => final.push(`${block.header.number}:${block.header.timestamp}`))
    return [name, { engine, validators, final }]
  })) as Record<string, { engine: PBFTConsensus; validators: ValidatorSet; final: string[] }>

  /** Deliver until nothing more comes, also not from work still going on. */
  const settle = async () => {
    for (let quiet = 0; quiet < 25;) {
      if (await network.drainAll()) quiet = 0
      else quiet++
      await new Promise((r) => setTimeout(r, 4))
    }
  }
  const block = (proposer: Uint8Array, timestamp: number): Block => ({
    header: {
      number: 1n, parentHash: new Uint8Array(32), stateRoot: new Uint8Array(32),
      txRoot: EMPTY_TX_ROOT, receiptRoot: new Uint8Array(32), timestamp, proposer,
    },
    transactions: [],
    signatures: [],
  })

  for (const n of names) nodes[n].engine.start()
  await nodes.a.engine.propose(block(key.a, 111))
  await settle()
  expect(names.map((n) => nodes[n].final.length), 'only d finalized').toEqual([0, 0, 0, 1, 0])
  slow = false

  // e takes a's place. Every validator applies the same change.
  if (change) for (const n of names) { nodes[n].validators.remove(key.a); nodes[n].validators.add(key.e) }

  timer.advance(10000)
  await settle()
  const inView1 = names.filter((n) => nodes[n].engine.currentView === 1n)
  expect(inView1.length, 'a quorum is in view 1').toBeGreaterThanOrEqual(3)
  const leader = inView1.find((n) => nodes[n].engine.isLeader)!
  await nodes[leader].engine.propose(block(key[leader], 222)).catch(() => {}) // busy, if it carried a block over
  await settle()
  for (const deliver of late) deliver() // nothing was lost
  await settle()
  return new Set(names.flatMap((n) => nodes[n].final.filter((f) => f.startsWith('1:'))))
}

it('without a set change, the block is carried over', async () => {
  expect([...await run(false)]).toEqual(['1:111'])
})

it('a set change in the middle of a round cannot fork the chain', async () => {
  expect([...await run(true)]).toEqual(['1:111'])
})
