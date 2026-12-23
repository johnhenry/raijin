# @johnhenry/raijin-mempool

[![npm version](https://img.shields.io/npm/v/%40johnhenry%2Fraijin-mempool.svg)](https://www.npmjs.com/package/@johnhenry/raijin-mempool)
[![license](https://img.shields.io/npm/l/%40johnhenry%2Fraijin-mempool.svg)](../../LICENSE)

Transaction mempool with fee-based ordering and eviction for the [Raijin](https://github.com/johnhenry/raijin) mesh rollup — a browser-native rollup framework where the users ARE the validators.

Accepts transactions, verifies signatures through an injected verifier, deduplicates by sender+nonce, orders by fee for block building, evicts the lowest-fee transaction when full, and optionally gossips accepted transactions to peers.

## Install

```bash
npm install @johnhenry/raijin-mempool
```

## The fee convention — read this first

`defaultFeeExtractor` reads **bytes 1 to 8 of `tx.data` as a big-endian uint64 fee**. Byte 0 is left for the transaction type that `@johnhenry/raijin-core`'s `StateMachine` reads. Data shorter than 9 bytes means a fee of `0n`.

**The default is not `tx.value`.** If your fee lives somewhere else, supply your own `FeeExtractor` (e.g. `(tx) => tx.value` for tip-style fees).

This pool *is* the one `@johnhenry/raijin-validator` runs. It used to ship a second, simpler class of the same name; it no longer does, and `Mempool` imported from either package is now this implementation — see "Which mempool am I holding?" below.

## Quick start

```js
import { Mempool, defaultFeeExtractor } from '@johnhenry/raijin-mempool'

const pool = new Mempool({
  verifier: async (tx) => myVerifySignature(tx), // required
  maxSize: 4096,                                 // default 4096
  feeExtractor: (tx) => tx.value,                // optional — see the fee convention above
  gossip: { broadcast: (tx) => channel.send(tx) }, // optional
})

pool.onDropped((tx, reason) => console.log('dropped:', reason))
// reasons: 'duplicate' | 'invalid-signature' | 'pool-full' | 'evicted'

await pool.submit(tx)          // true if accepted (also gossiped), false if dropped
const forBlock = pool.pendingForProposer(100) // first 100 in block order
```

## API

### `Mempool`

`new Mempool(config: MempoolConfig)` — `config.verifier` is required; `maxSize`, `feeExtractor`, `gossip` optional.

| Member | Purpose |
| --- | --- |
| `submit(tx): Promise<boolean>` | Dedup (sender+nonce) → verify signature → dedup again → evict-or-reject if full → accept + gossip. |
| `remove(tx): boolean` / `removeBatch(txs): number` | Drop by sender+nonce identity (e.g. after block inclusion). |
| `pending(): Transaction[]` | All transactions: each sender's in nonce order, senders ranked against each other by the fee of their lowest pending nonce. |
| `pendingForProposer(limit?): Transaction[]` | The same ordering, truncated to `limit`. |
| `has(tx)` / `hasNonce(sender, nonce)` | Membership checks by sender+nonce. |
| `hasCapacityFor(tx): boolean` | Cheap backpressure check, no signature verification: `true` while there is room, or when `tx` out-bids the lowest pending fee (so `submit` would evict). Added in 0.1.0 for `ValidatorNode` gossip. |
| `size` | Current count. |
| `onAccepted(handler)` / `onDropped(handler)` | Event hooks; `onDropped` receives a reason string. |

Eviction rule: when the pool is full, an incoming transaction must have a **strictly higher** fee than the current lowest to displace it. Equal fee ⇒ dropped as `'pool-full'`. The displaced transaction is emitted as `'evicted'`.

Identity is sender+nonce, not content: a second transaction from the same sender with the same nonce is a `'duplicate'` even if its fee is higher — there is no replace-by-fee. If two are submitted at once, the first to pass verification is accepted.

### `orderByFee(txs, feeExtractor): Transaction[]`

Pure sorting helper. Each sender's transactions stay in nonce order; the sender whose next transaction has the highest fee goes first (ties: lower nonce). A higher fee never moves a transaction ahead of the same sender's earlier nonce. Returns a new array; usable without a `Mempool`.

### `defaultFeeExtractor(tx): bigint`

The big-endian uint64 in `tx.data` bytes 1 to 8, as described above.

### Types

`MempoolConfig`, `FeeExtractor` (`(tx) => bigint`), `TransactionVerifier` (`(tx) => Promise<boolean>`), `GossipTransport` (`{ broadcast(tx) }`), `MempoolEvents`.

## Using it as a block builder's source

The intended consumption pattern — take the top of the pool, build, then prune exactly what was included:

```js
const txs = pool.pendingForProposer(maxTxPerBlock) // first N in that order
const block = await buildBlock(txs)                // your producer
// …after the block finalizes:
pool.removeBatch(block.transactions)               // prune by sender+nonce
```

`pending()` returns a fresh array each call, so it's safe to build from while `submit()`s keep arriving — but the pool contents can change between `pendingForProposer()` and `removeBatch()`, which is fine: `removeBatch` returns how many were actually removed, and transactions that arrived meanwhile simply wait for the next block.

## Which mempool am I holding?

One implementation, two import paths. `@johnhenry/raijin-validator` re-exports this class:

```js
import { Mempool } from '@johnhenry/raijin-mempool'   // same class
import { Mempool } from '@johnhenry/raijin-validator' // as this one
```

This was not always true, and older documentation says so: `raijin-validator` used to define its own FIFO `Mempool` with no signature verification that threw when full, and `ValidatorNode` used that one. It doesn't exist any more. `ValidatorNode` now constructs *this* pool, with `maxSize: maxMempoolSize` and a verifier built from the node's `identity.verify` — the same `SignatureVerifier` the state machine uses — so a transaction with a bad signature is rejected at `submitTransaction()` rather than becoming a revert receipt one block later.

Fee ordering is therefore active inside a validator by default. The one thing to watch is the fee convention above: `defaultFeeExtractor` reads `tx.data` bytes 1 to 8, so supply your own `FeeExtractor` if your transactions use those bytes for something else.

## Provenance

Previously published unscoped as [`raijin-mempool`](https://www.npmjs.com/package/raijin-mempool): `0.0.1` (initial release, 2026-03-15), then `0.0.2` (2026-07-16 — published with a broken build, because the release workflow used plain `npm publish`, which does not rewrite `workspace:*` internal dependency specifiers into real resolved versions; that tarball was unpublished), then `0.0.3` (2026-07-16, same day — republished correctly via `pnpm publish`, the last unscoped version, live until this move).

Moved into the `@johnhenry` npm scope and restarted at `0.0.0` — no functional changes in the move. The `workspace:*` publish bug can no longer recur: the monorepo has since converted to npm workspaces with real semver ranges, and releases go out via `npm publish --workspaces`. See the [root CHANGELOG](https://github.com/johnhenry/raijin/blob/main/CHANGELOG.md) for the full project history.

## License

MIT
