import { cryptoIdle } from '../crypto-activity.js'
import type { PartitionableNetwork } from './partitionable-network.js'

/**
 * Deliver messages until nothing is left to happen: no deliverable message,
 * and no engine still working on one (or on a timer that fired).
 *
 * Engines start some work without anyone awaiting it, e.g. the VIEW-CHANGE
 * a view timer asks for, so an empty queue does not mean that nothing is
 * coming. `cryptoIdle` waits for that work, however long it takes.
 *
 * Throws after `maxMessages`, so that a message loop fails instead of
 * hanging.
 */
export async function drainUntilIdle(network: PartitionableNetwork, maxMessages = 100_000): Promise<number> {
  let total = 0
  for (;;) {
    await cryptoIdle()
    const delivered = await network.drainAll()
    if (delivered === 0) return total
    total += delivered
    if (total > maxMessages) {
      throw new Error(`still not idle after ${total} messages`)
    }
  }
}
