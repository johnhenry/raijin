/**
 * Counts the `crypto.subtle` calls that have not settled yet.
 *
 * In a cluster on a mock clock and an in-memory network, `crypto.subtle`
 * (hashing, signing, verifying) is the only work that leaves the JavaScript
 * thread. So once no call is outstanding and the microtasks have run, no
 * engine can do anything more by itself. Waiting for that is exact; waiting
 * for a number of event-loop turns is a guess, and a wrong one on a busy
 * machine (raijin#85).
 */

let pending = 0
let started = 0

const subtle = globalThis.crypto.subtle
const METHODS = [
  'digest', 'sign', 'verify', 'importKey', 'exportKey', 'generateKey',
] as const

for (const name of METHODS) {
  const original = subtle[name] as (...args: unknown[]) => Promise<unknown>
  Object.defineProperty(subtle, name, {
    configurable: true,
    writable: true,
    value: async (...args: unknown[]) => {
      pending++
      started++
      try {
        return await original.apply(subtle, args)
      } finally {
        pending--
      }
    },
  })
}

/**
 * Wait until no `crypto.subtle` call is outstanding and everything that was
 * waiting for one has run.
 */
export async function cryptoIdle(): Promise<void> {
  let before: number
  do {
    before = started
    // One macrotask: all microtasks queued so far run before it.
    await new Promise((r) => setTimeout(r, 0))
  } while (pending > 0 || started !== before)
}
