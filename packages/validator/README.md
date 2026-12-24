# @johnhenry/raijin-validator

[![npm version](https://img.shields.io/npm/v/%40johnhenry%2Fraijin-validator.svg)](https://www.npmjs.com/package/@johnhenry/raijin-validator)
[![license](https://img.shields.io/npm/l/%40johnhenry%2Fraijin-validator.svg)](../../LICENSE)

Composition root wiring core, consensus, and mempool into a runnable validator node for the [Raijin](https://github.com/johnhenry/raijin) mesh rollup — a browser-native rollup framework where the users ARE the validators.

`ValidatorNode` assembles a `StateMachine`, a `PBFTConsensus` engine, the fee-ordered `Mempool` from `@johnhenry/raijin-mempool`, and a `BlockProducer`, then runs the loop: accept transactions → (if leader) build a block on the block timer → propose → finalize → apply state → prune mempool. You inject identity (keys + sign/verify), a network transport, a timer, and a state store — the node is transport-, storage-, and identity-agnostic.

## Contents

- [Install](#install)
- [Traps first](#traps-first)
- [Quick start — a one-validator chain](#quick-start-a-one-validator-chain)
- [API](#api)
- [Running more than one node](#running-more-than-one-node)
- [Persistence and restarts](#persistence-and-restarts)
- [Recovering a halted chain](#recovering-a-halted-chain)
- [Provenance](#provenance)
- [License](#license)

## Install

```bash
npm install @johnhenry/raijin-validator
```

## Traps first

- **`chainId` is required and has no default.** It is signed into every consensus vote; a default would be an id shared by every deployment that never chose one, letting votes replay between them. Give two different deployments two different ids.
- **`Mempool` is re-exported from `@johnhenry/raijin-mempool`.** This package used to ship its own simpler FIFO class of the same name; it no longer does. `ValidatorNode` wires the real one: fee-ordered, sender+nonce deduplicated, signature-verified against the same `SignatureVerifier` the state machine uses, and evicting the lowest-fee transaction when full rather than throwing. `import { Mempool } from '@johnhenry/raijin-validator'` still works and now gives you that pool.
- **`submitTransaction()` rejects rather than accepts-and-reverts.** An invalid signature, a duplicate sender+nonce, or a full pool with nothing cheaper to evict all make it **throw**, before the transaction ever occupies block space. A bad *nonce* is still only caught at execution, as a `revert` receipt — the mempool deduplicates nonces but does not know the account's current one.
- **`validators` must include this node's own public key**, or `isLeader` is never true and (with `n = 1`) nothing ever finalizes. All nodes must pass the same keys in the same order.
- **Block headers commit to transactions *and* to state.** `BlockProducer` fills `txRoot` up front and leaves `stateRoot`/`receiptRoot` zeroed in the proposal, because neither can be known before the block runs — the consensus digest is taken over that pre-execution header. PBFT then fills in the real `stateRoot` and `receiptRoot` after applying the block, and `advance()` hashes *that* completed header for the next block's `parentHash`. So the chain link commits to the executed result, while the digest nodes voted on commits to the proposal.
- **`parentHash` is the parent's block hash**, `blockHash(parent)` = `H(encodeBlockHeader(parent.header))` — not the parent's state root, which is what it used to be. It therefore commits to the parent's transactions, proposer, timestamp and roots, so "same height, different history" is detectable from headers alone.
- **Quorum is `n - f`, not `2f + 1`.** At `n = 1` quorum is 1 (which is what the single-node quick start below exploits), but at `n = 2` it is 2 and at `n = 3` it is 3 — a single node cannot finalize alone at any validator count. You still get no fault *tolerance* below `n = 4`. See `@johnhenry/raijin-consensus`.

## Quick start — a one-validator chain

```js
import { InMemoryStateStore } from '@johnhenry/raijin-core'
import { ValidatorNode } from '@johnhenry/raijin-validator'

const node = new ValidatorNode({
  chainId: 1n,                             // required — no default
  identity: { publicKey, sign, verify },   // your keys; verify checks tx AND vote signatures
  transport: { broadcast() {}, send() {}, onMessage() {} }, // single node: no peers
  timer: { set: (ms, cb) => setTimeout(cb, ms), clear: clearTimeout },
  store: new InMemoryStateStore(),
  validators: [publicKey],                  // include self!
  blockTime: 2000,
})

node.onBlockFinalized((block, receipts) => console.log('block', block.header.number))
node.start()

const txHashHex = await node.submitTransaction(signedTx)
```

With one validator the node is always leader: the block timer fires, `BlockProducer` drains the mempool, `propose()` runs, and quorum (1) finalizes immediately. A runnable version, including genesis funding, is in [`examples/06-validator-lifecycle.mjs`](https://github.com/johnhenry/raijin/blob/main/examples/06-validator-lifecycle.mjs).

## API

### `ValidatorNode` / `ValidatorNodeConfig`

Config: `chainId` (**required**, `bigint`), `identity` (`{ publicKey, sign, verify }`), `transport` (`NetworkTransport`), `timer` (`ConsensusTimer`), `store` (`StateStore`), plus optional `blockTime` (ms, default 2000), `validators` (default `[]` — see trap above), `maxTxPerBlock` (default 100), `maxMempoolSize` (default 4096), `gossip`, `genesis`, `genesisHash` (below), `checkpoint` (see [Persistence and restarts](#persistence-and-restarts)) and `unsafeDiscardVotesAtHeight` (see [Recovering a halted chain](#recovering-a-halted-chain)).

**`identity.verify` argument order changed in 0.1.0** to `(publicKey, signature, message)` — see `@johnhenry/raijin-core`.

`identity.verify` is used for two different jobs: the state machine and the mempool check transaction signatures with it, and consensus checks every PRE-PREPARE/PREPARE/COMMIT/VIEW-CHANGE vote with it. A verifier that returns `true` unconditionally therefore disables vote authentication as well as transaction validation.

| Member | Purpose |
| --- | --- |
| `start()` / `stop()` | Start/stop consensus and the block-production timer loop. Idempotent. |
| `submitTransaction(tx): Promise<string>` | Verifies and adds to the mempool; resolves to the tx hash hex (hash of the *signed* encoding). Throws on an invalid signature, a duplicate sender+nonce, or a full pool. |
| `onBlockFinalized(handler)` | `(block, receipts) => void` after every finalized block. |
| `latestBlock` | Most recently finalized `Block` (or the one adopted by a state sync, or restored from the checkpoint), else `null`. |
| `ready(): Promise<void>` | Resolves once genesis is applied and any checkpoint is loaded; rejects if the genesis check fails. A checkpoint that does not match the store sets `needsSync` instead. |
| `ValidatorNode.create(config): Promise<ValidatorNode>` | Constructs a node and awaits `ready()` (except for a node that still needs `fetchGenesis()`). |
| `fetchGenesis({ timeoutMs? }): Promise<GenesisConfig>` | Asks peers for the genesis matching `genesisHash` (see [Genesis](#genesis)). |
| `genesisBlock` / `genesis` | Block 0 and the `GenesisConfig` in use, or `null`. |
| `checkpointError` | The most recent `checkpoint.save` failure, if any (see [Persistence and restarts](#persistence-and-restarts)). |
| `needsSync` / `needsSyncReason` | `true` while the node may not vote or propose because its checkpoint and store disagreed at start, and why (see [Persistence and restarts](#persistence-and-restarts)). |
| `exportSyncState(): Promise<ValidatorSyncState>` | State, last finalized block and consensus round, for a peer that is behind. Needs a `SyncableStateStore`. Rejects while `needsSync`. |
| `importSyncState(state): Promise<void>` / `syncFrom(peer): Promise<void>` | Adopt a peer's exported state (call `start()` first). `syncFrom` is export plus import for a peer in the same process. |
| `running` | Boolean. |
| `consensus` / `mempool` / `stateMachine` / `blockProducer` | The wired sub-components, exposed for advanced use (e.g. `node.stateMachine.getAccount(addr)`). |

Block-production errors inside the timer loop are swallowed by design (not being leader or having an empty mempool is normal); drive `node.blockProducer.produceBlock()` manually if you need the error.

#### Transaction gossip (default on)

`gossip?: { enabled?: boolean, fanout?: number, maxHops?: number }` — `submitTransaction` also relays the tx to the other validators over the same `transport` (a `tx-gossip` message; `PBFTConsensus` ignores it), so a client can submit to **any** validator and whichever one leads will include it. Before this, only the node you submitted to knew about the tx.

- **Dedupe:** by signed-tx hash (bounded FIFO seen-set) on top of the mempool's sender+nonce rule, so the relay storm terminates.
- **Hops:** the originator sends at hop 1; a receiver relays (to everyone except the sender) only while `hops < maxHops`. Default `maxHops: 2`.
- **Fanout:** default is `transport.broadcast`; with `fanout: k` each round goes to `k` random other validators via `send` (use with larger `maxHops`).
- **Backpressure:** an inbound tx is dropped before signature verification when the pool is full and it cannot out-bid the lowest-fee pending tx (`Mempool.hasCapacityFor`), when more than 64 verifications are already in flight, or when its nonce is already consumed on-chain. Only txs the mempool actually accepted are relayed. Only validators' gossip is accepted.
- `enabled: false` restores the old local-only behaviour. All nodes need a transport that carries `bigint`/`Uint8Array`: use `codecTransport` (see below).

#### Genesis

`genesis?: GenesisConfig`, `genesisHash?: Uint8Array` (see `@johnhenry/raijin-core`). With `genesis`, every node derives the same block 0 from the config; a fresh store is seeded with the genesis accounts, `validators` come from the config (set one or the other; they must match), `genesis.chainId` must equal `chainId`, and the first block's `parentHash` is the genesis hash. `await node.ready()` (or `await ValidatorNode.create(config)`) surfaces a genesis problem: if `genesisHash` is given and the config does not hash to it the node **refuses to run** (`ready()` rejects, `start()` never starts consensus). A node whose genesis differs from the cluster's (and was not pinned) computes a different block 0, so it ignores the cluster's blocks (parent hash mismatch) and never finalizes anything.

A node can also be started with **only** `genesisHash` (no `genesis`, no `validators`) and call `await node.fetchGenesis({ timeoutMs })`: it asks peers (`genesis-request`/`genesis-response` over the transport) and adopts the first response that hashes to the expected hash; others are ignored, and it rejects on timeout. **Trust model:** the hash (or the config) must be obtained out of band — a config file, release notes, an operator you trust. A peer cannot vouch for the genesis it serves, so there is no trustless bootstrap; fetching only saves you from distributing the full validator list and initial state, it does not remove the need to know the hash. Without `genesis` the node behaves as before (no block 0, first parent hash all zeros); all nodes of a chain must use the same mode.

### `BlockProducer` / `BlockProducerConfig`

Config: `proposer` (pubkey), `consensus`, `mempool`, optional `maxTxPerBlock` (default 100) and `canPropose` (`() => boolean`, default always).

- `produceBlock(): Promise<Block | null>` — returns `null` when not leader, mempool empty, or `canPropose` returns `false`; otherwise builds a block (Merkle `txRoot` over signed-tx hashes) and calls `consensus.propose()`.
- `advance(block): Promise<void>` — called after finalization to bump `nextBlockNumber` and set the next `parentHash` to `await blockHash(block)`. **Async** — it hashes the parent header, so callers must `await` it.
- `nextBlockNumber: bigint` — getter.

### `Mempool` (re-exported)

`export { Mempool } from '@johnhenry/raijin-mempool'` — a convenience re-export, not a separate implementation. See that package's README for the full API (`submit`, `pendingForProposer`, `removeBatch`, the fee convention and the eviction rule). `ValidatorNode` constructs it with `maxSize: maxMempoolSize` and a verifier built from `identity.verify`.

## Running more than one node

Everything above scales to a real mesh, but four things change:

1. **The transport becomes real.** Every node's `transport.broadcast`/`send` must reach every other validator, and `onMessage` reports the sender's public key as `from`. Consensus no longer *trusts* that value — every vote's signature is verified against it, so a transport that lies about `from` produces messages that fail verification and are dropped. What the transport still owes you is delivery: nothing here retries or reorders, so a lossy transport costs liveness, not safety. Consensus, `tx-gossip` and genesis messages carry `bigint`s and `Uint8Array`s, so they cannot be JSON'd. Implement the byte-level `BytesTransport` and wrap it with `codecTransport` from `@johnhenry/raijin-consensus`, which uses the canonical wire codec in `@johnhenry/raijin-core` (no hand-rolled replacer/reviver needed).
2. **`validators` must be byte-identical on every node** — same keys, same order. Leader election is positional (`view % n`), so a different ordering means nodes disagree about who may propose and nothing ever finalizes, with no error to tell you why.
3. **Quorum math starts to matter.** Quorum is `n - f` with `f = floor((n - 1) / 3)`: at n = 4 you tolerate one faulty node (quorum 3), at n = 3 quorum is 3 and you tolerate none. Pick n = 3f + 1 for the f you actually need — that is where `n - f` is also the minimum, `2f + 1`.

4. **Every node needs the same `chainId`**, and two different deployments need two different ones. That is what stops one network's votes being counted by the other.

Multi-node scenarios — leader crashes, partitions, membership churn — are exercised by the repo's internal `raijin-test-harness` package (`TestOrchestrator` + `PartitionableNetwork` + invariant checkers) rather than examples, because they're timing-sensitive by nature. Read the harness tests for working multi-node wiring.

## Persistence and restarts

`checkpoint?: CheckpointStore` (`{ load(): Promise<Uint8Array | null>; save(record): Promise<void> }`) makes a restarted validator resume from its last committed block instead of genesis, and remember what it voted for. **Any validator that may restart needs one**: without it a restarted validator counts as faulty, and more than `f` of them can fork the chain ([#69](https://github.com/johnhenry/raijin/issues/69)). Pair it with a durable `store` (`PersistentStateStore` from `@johnhenry/raijin-core`):

```ts
const store = await PersistentStateStore.open(new IndexedDbKVBackend({ name: 'chain-state' }))
const checkpoint = kvCheckpointStore(new IndexedDbKVBackend({ name: 'chain-checkpoint' }))
const node = await ValidatorNode.create({ ..., store, checkpoint })
```

- On every finalized block, and before every vote, the node saves `{ latestBlock, view, votes }` (wire-codec encoded): usually three writes per block. `save` must not resolve until the record would survive a crash. Records without `votes`, from 0.3.0 and earlier, still load. On start (during `ready()`) it loads it, checks that the block's `stateRoot` equals the store's root, and resumes block numbering, parent-hash linkage and consensus's chain tip from it.
- Use a **separate** storage location from the state store; a shared key space would put the record inside the state root.
- Ordering: transactions reach the state store before the checkpoint is written, so after a crash the store can be one block ahead of the checkpoint. The node then keeps the votes in the checkpoint and starts with `needsSync` true: `ready()` resolves, but it does not vote, propose or export its state, even when `running`, until a sync has made the two agree again. **Check `needsSync` after `ready()`** and do not delete the checkpoint, because the votes in it are what keeps this validator from counting as faulty:

  ```ts
  node.start()
  await node.ready()
  if (node.needsSync) await node.importSyncState(stateFromAPeer) // or syncFrom(peer)
  ```

  The peer has to be at the checkpoint's block or later, and its state has to match its own latest block; otherwise the import rejects, changes nothing, and can be tried again with another peer. A chain with a single validator has no peer to sync from.
- With a `genesis` the same check covers a checkpoint that has no final block yet, which needs a store still at the genesis state. Without a `genesis` there is nothing to compare with, so a crash while block 1 was being saved goes unnoticed.
- `ready()` still rejects on a mismatch if the `store` is not a `SyncableStateStore`, as such a node cannot sync.
- A failed `save` does not halt finalization, but a vote that could not be saved is not sent; see `node.checkpointError`.
- A restarted node resumes in the view it last voted in, and catches up with later ones through the normal protocol or `importSyncState`. If it had voted for a block that is still undecided, it proposes and votes for nothing else until the next view, which can cost one `viewTimeout`.
- `importSyncState` awaits `store.flush()` when the store has one, so synced state is durable before the node continues, and then writes the checkpoint. A crash between the two is the case above: the node needs another sync.

## Recovering a halted chain

The chain goes on as long as no more than `f` validators are missing (1 of 4, 2 of 7). If more are gone **for good** (keys or disks lost), it stops, and restarting the others with a shorter `validators` list does not help: each keeps the set it was using for the block it has not decided ([#78](https://github.com/johnhenry/raijin/issues/78)). If the missing ones can come back with their checkpoints, wait for them instead. Nothing below is needed then.

`unsafeDiscardVotesAtHeight: n` makes a node that starts with block `n` undecided forget its votes, keep its last final block `n - 1`, and use the configured `validators` at once.

> **This can fork the chain.** Votes are what stops two different blocks `n` from both becoming final. A validator that is gone, or a client that heard from it, may already have block `n` as final. The checks below find that out as long as the remaining validators are honest and still have their checkpoints, and as long as fewer validators are being removed than make a quorum (3 of 4, 5 of 7; that many could have finalized a block without any of the others).

All remaining operators have to do this together:

1. **Bring the remaining nodes to one height.** Compare `latestBlock` on all of them, and `syncFrom` the highest on the others. If any node, also one that is being removed, has a later final block, that one counts.
2. **Stop every node**, also the removed ones that still run, with `node.stop()`, but keep the remaining processes: step 3 reads from them. Make sure the removed validators do not start again: one that comes back with its old set cannot join, but it can still show others a different block. When all have stopped, compare `latestBlock` once more, since a late message may have finalized a block in between, and `syncFrom` again if they differ. `n` is the number of that block plus 1. Back up the checkpoints.
3. **Look for a block that may be final elsewhere.** Do this only now: while a node runs, it can still help to finalize a block that it did not show before. On every remaining node, read `node.consensus.exportSyncState().prepared` (`encodeMessage` and `decodeMessage` are in `@johnhenry/raijin-core`, `save` is yours):

   ```ts
   const { prepared } = node.consensus.exportSyncState()
   if (prepared?.block.header.number === n) save(encodeMessage(prepared.block), prepared.view)
   ```

   - Set on none: no removed validator has finalized block `n`.
   - Set on at least one: it may be final. Keep the block with the highest `prepared.view`; it has to be proposed again in step 5.
4. **Restart the nodes** with the same new `validators`, in the same order, and with `unsafeDiscardVotesAtHeight: n`. Start the first validator in the list last, because it leads view 0. After `ready()`, `node.consensus.votesDiscarded` must be `true` on each. If not, stop: `n` or `validators` is wrong, or the node had recorded no vote.
5. **If step 3 found a block**, propose it on the first validator right after it starts, before anything else can be:

   ```ts
   node.start()
   await node.consensus.propose(decodeMessage(savedBlock))
   ```

   It then becomes final as the same block, with the same hash. Submit no transactions before that: without any, no node proposes a block of its own. If the view changes first, propose the block again on the node where `node.consensus.isLeader` is now true. Any other block `n` may be a fork.
6. **When block `n` is final on every node, remove the option.** A node that was restarted in between and stays behind needs a `syncFrom`. The option does nothing at any other height, and it does not drop votes made under the new set, so forgetting it, or restarting in between, does no harm.

With a `genesis`, set `validators` as well as `genesis`. The option allows the two to differ, and the genesis hash stays the same. In that case **keep both settings for good** instead of step 6: without the option such a node refuses to start, and with only `genesis` it would go back to the old validators.

The new set tolerates fewer faults: two validators left of four need both to be online. The list may name replacements too; each needs a state sync before it can vote.

## Provenance

Previously published unscoped as [`raijin-validator`](https://www.npmjs.com/package/raijin-validator): `0.0.1` (initial release, 2026-03-15), then `0.0.2` (2026-07-16 — published with a broken build, because the release workflow used plain `npm publish`, which does not rewrite `workspace:*` internal dependency specifiers into real resolved versions; that tarball was unpublished), then `0.0.3` (2026-07-16, same day — republished correctly via `pnpm publish`, the last unscoped version, live until this move).

Moved into the `@johnhenry` npm scope and restarted at `0.0.0` — no functional changes in the move. The `workspace:*` publish bug can no longer recur: the monorepo has since converted to npm workspaces with real semver ranges, and releases go out via `npm publish --workspaces`. See the [root CHANGELOG](https://github.com/johnhenry/raijin/blob/main/CHANGELOG.md) for the full project history.

## License

MIT
