# @johnhenry/raijin-consensus

[![npm version](https://img.shields.io/npm/v/%40johnhenry%2Fraijin-consensus.svg)](https://www.npmjs.com/package/@johnhenry/raijin-consensus)
[![license](https://img.shields.io/npm/l/%40johnhenry%2Fraijin-consensus.svg)](../../LICENSE)

PBFT consensus and leader rotation for the [Raijin](https://github.com/johnhenry/raijin) mesh rollup — a browser-native rollup framework where the users ARE the validators.

Implements a simplified Practical Byzantine Fault Tolerance protocol: the leader broadcasts PRE-PREPARE with a proposed block, validators answer PREPARE, then COMMIT, and the block finalizes once a quorum of `n - f` commits is collected. View changes rotate the leader when it stops proposing. Every vote is signed and verified against a payload that names the chain, the validator set, the phase, the view and the sequence, so no signature is reusable anywhere else. Transport and timers are injected, so the engine runs over WebRTC, WebSockets, or an in-memory bus, and tests can drive time deterministically.

## Contents

- [Install](#install)
- [Quorum math — read this before choosing a validator count](#quorum-math-read-this-before-choosing-a-validator-count)
- [What the engine authenticates, and what is still yours](#what-the-engine-authenticates-and-what-is-still-yours)
- [Quick start](#quick-start)
- [API](#api)
- [Provenance](#provenance)
- [License](#license)

## Install

```bash
npm install @johnhenry/raijin-consensus
```

## Quorum math — read this before choosing a validator count

`quorumSize() = n - f` with `f = floor((n - 1) / 3)`:

| validators (n) | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| tolerated faults (f) | 0 | 0 | 0 | 1 | 1 | 1 | 2 | 2 | 2 | 3 |
| quorum (q) | 1 | 2 | 3 | 3 | 4 | 5 | 5 | 6 | 7 | 7 |

Safety needs any two quorums to overlap in at least one honest node — `2q - n >= f + 1`. `q = n - f` satisfies that at every `n`. At the canonical PBFT sizes (`n = 3f + 1`: 1, 4, 7, 10, …) it is exactly `2f + 1`; everywhere else it is strictly larger, which is the point. `q = 2f + 1` **is not safe off those sizes**, and at `n = 2` or `n = 3` it degenerates to `q = 1` — one node reaching its own PREPARE and COMMIT quorum and finalizing blocks alone. That is what this package used to do, and it does not any more.

You still get no Byzantine *tolerance* below `n = 4` — with `f = 0` a single faulty node is one too many — but a faulty node can no longer finalize by itself: at `n = 3` it needs all three.

Two more sharp edges:

- **`chainId` is required and has no default.** It is signed into every vote. A default would be an id shared by every deployment that never chose one, and votes would then replay verbatim between them (testnet into mainnet, a fork into its parent). `PBFTConsensus` throws `TypeError` if it is missing.
- **The engine never builds blocks.** The leader's block timer fires into a no-op; something external (`BlockProducer` in `@johnhenry/raijin-validator`) must construct a block and call `propose()`.

## What the engine authenticates, and what is still yours

Earlier versions of this package collected vote signatures without checking them and told you that authentication was your transport's job. It isn't any more. Be precise about the new line, because the half that is still yours has not moved.

**The engine now guarantees, on every PRE-PREPARE, PREPARE, COMMIT and VIEW-CHANGE it acts on:**

- **The signature is verified** against the claimed sender, through the `verify` (`SignatureVerifier`) you inject. Since 0.1.0 that interface is `verify(publicKey, signature, message)` (it was `(message, signature, publicKey)`). A message that fails is dropped before it reaches any counter. `verify` is a required config field — there is no unverified mode to fall back into.
- **The signature is bound to its scope.** A vote is signed over `voteDigest({ phase, chainId, epoch, view, sequence, digest })`, so one signature authorizes exactly one phase, of one round, at one sequence, on one chain, under one validator set. A PREPARE is not a COMMIT. A vote from view 4 is not a vote in view 5. A testnet vote is not a mainnet vote. A vote cast before a membership change is not a vote after it — `epoch` is a digest of the exact set and order, so a removed validator's still-valid signatures stop counting toward the quorum of the set that removed it.
- **`chainId` and `epoch` come from this node, never from the message.** A peer cannot tell you which chain or which set its vote should count under; it can only produce a signature that matches your scope or does not.
- **A sender counts once.** VIEW-CHANGE messages are deduplicated by sender, and PREPARE/COMMIT are collected into per-digest sets keyed by validator, so re-broadcasting cannot manufacture a quorum from one node.
- **A block's transactions match its header.** Votes cover the header only, so a proposal or certificate whose `txRoot` is not the Merkle root of its transactions is refused, and `propose()` throws for one.
- **Views only move forward.** A recorded VIEW-CHANGE quorum stays valid forever, so replaying one would otherwise rewind the view and clear every in-flight round indefinitely. `newView <= currentView` is dropped, for both VIEW-CHANGE and NEW-VIEW.

**Still yours:**

- **Delivery.** The engine never retries, never orders, never detects a dropped message. If your transport loses PREPAREs, rounds simply time out into view changes. Liveness is a transport property; only safety is defended here.
- **Sybil resistance and the membership list itself.** `from` is checked for membership in the `ValidatorSet` you supply, and *that* is what the signature then proves. The engine has no opinion on who belongs in the set or how it changes — it will faithfully authenticate a vote from a validator you should never have admitted.
- **Confidentiality and DoS.** Nothing here is encrypted, and signature verification happens per message, so an unauthenticated peer that can reach `onMessage` can still make you do work. Rate-limit at the transport.
- **The verifier's correctness.** `verify` is injected. An implementation that returns `true` unconditionally reinstates every hole listed above; `ed25519Verifier` from `@johnhenry/raijin-core` is the real one.

## Quick start

```js
import { StateMachine, InMemoryStateStore, ed25519Verifier } from '@johnhenry/raijin-core'
import { PBFTConsensus, ValidatorSet } from '@johnhenry/raijin-consensus'

const consensus = new PBFTConsensus({
  identity: myPublicKey,             // 32 bytes
  chainId: 42n,                      // required, no default — see above
  validators: new ValidatorSet([myPublicKey, peerA, peerB, peerC]),
  transport,                         // NetworkTransport — your WebRTC/WebSocket bridge
  timer: { set: (ms, cb) => setTimeout(cb, ms), clear: clearTimeout },
  stateMachine: new StateMachine(new InMemoryStateStore(), verifier),
  sign: (msg) => wallet.sign(msg),
  verify: ed25519Verifier,           // required — every vote is checked with this
  blockTime: 2000,                   // default 2000
  viewTimeout: 10000,                // default 10000
})

consensus.onBlockFinalized((block, receipts) => console.log('final', block.header.number))
consensus.onViewChange((view) => console.log('new view', view))
consensus.start()

if (consensus.isLeader) await consensus.propose(block)
```

`propose()` throws unless this node is the current leader **and** `phase` is `Idle` — one consensus round at a time. On finalization the engine applies the block via `stateMachine.applyBlock()`, notifies handlers, and resets to `Idle`.

## API

### `PBFTConsensus`

`new PBFTConsensus(config: PBFTConfig)` — config fields: `identity`, `chainId` (**required**, `bigint`), `validators`, `transport`, `timer`, `stateMachine`, `sign`, `verify` (**required**, `SignatureVerifier`), optional `blockTime` (ms, default 2000), optional `viewTimeout` (ms, default 10000), optional `voteStore` (see [Restarts](#restarts)), optional `unsafeDiscardVotesAtHeight` (`bigint`, see [Recovering a halted chain](#recovering-a-halted-chain)).

| Member | Purpose |
| --- | --- |
| `restore(): Promise<void>` | Loads the `voteStore`. Required once before `start()` if there is one; after `seedFinalized()` if the node resumes from a block. |
| `start()` / `stop()` | Arm/clear timers and begin/stop processing messages. Messages received while stopped are dropped. |
| `propose(block): Promise<void>` | Leader-only. Broadcasts PRE-PREPARE (+ its own PREPARE) and increments the sequence. |
| `onBlockFinalized(handler)` | `(block, receipts) => void` after quorum commit + state application. |
| `onViewChange(handler)` | `(newView: bigint) => void` after a view change takes effect. |
| `currentView` / `currentSequence` | `bigint` counters. |
| `phase` | `PBFTPhase`: `Idle → PrePrepared → Prepared → Committed → Idle`. |
| `isLeader` / `currentLeader` | Leader for the current view (round-robin over the validator set). |
| `running` | Whether `start()` has been called. |
| `votesDiscarded` | Whether `restore()` ignored the recorded votes because of `unsafeDiscardVotesAtHeight`. |

View changes: if the view timer expires without progress, the node broadcasts `view-change` for `view + 1`; once `quorumSize()` validly-signed view-change messages from *distinct* senders accumulate, everyone rotates, clears in-flight rounds, and the new leader takes over. A view change only ever moves forward — a message for a view at or below the current one is dropped, so a replayed quorum cannot rewind the node.

What a node keeps per validator is limited, however many messages that validator signs: one PREPARE and one COMMIT for the current round (only for the proposed block, once there is a proposal), the same for up to two rounds it has not reached yet, and its `view-change` for the highest view. The size of a single message is for the transport to limit.

A node does not always wait for its own timer. When `f + 1` validators (`maxFaults + 1`) have asked for views above its own, it asks for the smallest of those, which may be more than one ahead. `f` faulty validators cannot trigger this. It brings together validators that are in different views, which a validator-set change can cause ([#74](https://github.com/johnhenry/raijin/issues/74)): a quorum signed under the old set proves nothing to the new one, so nobody can show a peer how it got to its view. **Limit:** if a set change leaves validators in different views *while others are offline*, those that remain may be neither a quorum for one view nor `f + 1` for later ones. They then make no progress until enough of the others are back.

A block that may have been finalized survives the view change ([#68](https://github.com/johnhenry/raijin/issues/68)):

- **Leaving a view is final.** Once a node broadcasts `view-change` it accepts no PRE-PREPARE, PREPARE or COMMIT for the view it is leaving, nor for any other before the one it asked for, and `propose()` throws. If it timed out alone, it stays silent until a quorum joins it in a later view or it is brought up to date with `importSyncState`.
- **`view-change` carries a prepared certificate** (`prepared: PreparedCertificate | null`): the last block the sender saw reach a PREPARE quorum, with those signed PREPAREs as proof. A `view-change` whose certificate does not check out is dropped whole.
- **The new leader re-proposes automatically.** Among the certificates in its quorum for the next height it takes the one from the highest view, and proposes that block itself; there is no need to call `propose()` for it.
- **Followers verify that it did.** The rule is per block *height*, not per sequence. A follower checks the proposal against the quorum it entered the view on, or else against the quorum the leader attaches to its first proposal of the view (`viewChanges`), and refuses any other block.

### Restarts

A validator that restarts must not contradict what it voted for before ([#69](https://github.com/johnhenry/raijin/issues/69)). Give it a `voteStore` (`{ load(): Promise<Uint8Array | null>; save(record): Promise<void> }`). The engine saves one record before every proposal, PREPARE, COMMIT and `view-change`: its view, the block it voted for, its latest certificate, and the validator set in use. After a restart it votes for no other block at that height in that view.

- `save` must not resolve until the record would survive a crash. If it rejects, the vote is not sent.
- `ValidatorNode` does all this for you when it has a `checkpoint`.
- **Without a `voteStore`, or if its record is lost, a restarted validator counts toward the `f` faults tolerated.** With four validators, two such restarts at the same height can fork the chain, even one after the other.

### Changing the validator set

`add` and `remove` may be called at any time, but once started the engine uses the new set only when its next block is final (or `seedFinalized` gives it one). Until then votes and certificates belong to the old set, and a change would hide a block that is already final somewhere.

- **Every node must make the same change at the same height**, for example in an `onBlockFinalized` handler for the block that decides it. There the change takes effect right away. One made later has to wait, and a node that restarts while it waits, before voting at that height, comes back with the new set too early: the others ignore it until that block is final and it has synced.
- A removed validator should keep running until the others have finalized that block, since its vote still counts for it.
- The engine works on a copy made with `all()`, so overriding methods in a `ValidatorSet` subclass has no effect on it.

### Recovering a halted chain

If more than `f` validators are gone for good, no block becomes final any more. Removing them from the set does not help, because the change waits for the next final block, and a node restarted with a `voteStore` keeps the set it recorded ([#78](https://github.com/johnhenry/raijin/issues/78)).

`unsafeDiscardVotesAtHeight` is the way out. Stop **every** remaining engine and start each again with the same smaller `validators` and with this option set to the number of the block that cannot be decided (the last final one plus 1). `restore()` then ignores the recorded votes, and the new set applies from that block on. `votesDiscarded` tells you whether it did.

**It is unsafe because it gives up the guarantee against forks for that block.** If a validator that is gone, or anyone it told, has block `n` as final, the remaining ones may now finalize a different block `n`. The [validator README](https://github.com/johnhenry/raijin/blob/main/packages/validator/README.md#recovering-a-halted-chain) says how to check for that first and what to do then; follow it for a bare engine as well.

The option does nothing at any other height, and nothing to votes already recorded under the new set. So an engine that restarts with it does not contradict what it voted for after the recovery. There is no way to do this on a running engine.

### `ValidatorSet`

`new ValidatorSet(validators?: Uint8Array[])` — ordered set of 32-byte public keys.

- `add(pubkey)` / `remove(pubkey)` / `has(pubkey)` — membership; `add` returns `false` on duplicates.
- `epoch(): Promise<Uint8Array>` — a 32-byte digest of this exact set, in this exact order. Every vote signature covers it, which is what stops votes crossing a membership change. It is a digest rather than a counter on purpose: two nodes that applied *different* changes would still agree on "epoch 2" and go on counting each other's votes, whereas disagreeing about who is in the set makes them disagree about the epoch. Order is included because `leaderForView` picks by index, so the same members in a different order are genuinely a different set. Memoized, and invalidated by `add`/`remove`.
- `leaderForView(view)` — deterministic round-robin: `validators[view % n]`. Throws on an empty set.
- `quorumSize()` / `maxFaults` — the math above (`n - f` and `floor((n - 1) / 3)`).
- `size` / `all()` / `at(index)` — inspection.

Every node must construct its `ValidatorSet` with the **same keys in the same order**, or leader election disagrees and nothing finalizes.

### Types

`PBFTConfig`, `PBFTPhase`, `NetworkTransport` (`broadcast`/`send`/`onMessage`), `ConsensusTimer` + `TimerHandle` (`set`/`clear` — injectable for deterministic tests), and the message union `ConsensusMessage` = `PrePrepareMessage | PrepareMessage | CommitMessage | ViewChangeMessage | NewViewMessage | TxGossipMessage | GenesisRequestMessage | GenesisResponseMessage`.

### Transports and the wire — `BytesTransport`, `codecTransport`, `encodeConsensusMessage`, `decodeConsensusMessage`

`NetworkTransport` is typed over message **objects**, which carry `bigint` and `Uint8Array` and so cannot be `JSON.stringify`d. The contract:

- **In-process transports** (tests, same-thread buses) may pass the objects straight through.
- **Anything that crosses a process boundary** (WebSocket, WebRTC data channel, wsh stream) should implement the byte-level `BytesTransport` — `broadcast(bytes)`, `send(to, bytes)`, `onMessage((from, bytes) => ...)` — and be wrapped: `new ValidatorNode({ transport: codecTransport(myBytesTransport), ... })`. `codecTransport` encodes on send and decodes on receive with the canonical codec from `@johnhenry/raijin-core` (byte-level spec in its README). Payloads that fail to decode or are not consensus messages are dropped (report them via `codecTransport(inner, { onError })`); they never throw into your socket.
- Either way `from` must be the **authenticated** peer key the transport established (e.g. from the handshake), never something read out of the payload. Consensus verifies every vote's signature against it. Delivery should be reliable and ordered per peer.

`encodeConsensusMessage(msg): Uint8Array` / `decodeConsensusMessage(bytes): ConsensusMessage` are the same codec with a shape check (types, `bigint` views/sequences, `Uint8Array` digests/keys/signatures, well-formed `view-change` certificates, including those nested in `new-view` and `pre-prepare`). They cover every member of `ConsensusMessage`, including `tx-gossip` and `genesis-request`/`genesis-response`. The test harness network is bytes-only and runs four validators through it.

### `voteDigest(vote: Vote)` / `preparedDigest(prepared)` / `NO_BLOCK_DIGEST`

The bytes a validator signs for one vote, exported so a transport, relay or test can construct and check a vote without re-deriving the layout — there is one definition and this is it.

```ts
voteDigest({ phase, chainId, epoch, view, sequence, digest }): Promise<Uint8Array>
```

`H(tag ‖ 0x00 ‖ chainId ‖ epoch ‖ view ‖ sequence ‖ digest)`, integers LEB128, `epoch` and `digest` length-prefixed, so every field is self-delimiting and no two distinct votes share an input. `phase` is a `VotePhase` (`'pre-prepare' | 'prepare' | 'commit' | 'view-change'`) selecting the domain tag. For VIEW-CHANGE the `digest` is `await preparedDigest(prepared)`, which binds the certificate the message carries (its view, sequence and block), so it cannot be stripped or swapped. With no certificate that is `NO_BLOCK_DIGEST` (32 zero bytes).

It takes one object rather than positional arguments deliberately: four of the six fields are bigints or byte strings of the same shape, and a transposed pair would silently sign a valid-looking signature over the wrong scope.

Consensus messages carry `bigint`s and `Uint8Array`s, so they cannot be JSON'd as they are. Use `codecTransport` (above) rather than writing a replacer/reviver pair.

## Provenance

Previously published unscoped as [`raijin-consensus`](https://www.npmjs.com/package/raijin-consensus): `0.0.1` (initial release, 2026-03-15), then `0.0.2` (2026-07-16 — published with a broken build, because the release workflow used plain `npm publish`, which does not rewrite `workspace:*` internal dependency specifiers into real resolved versions; that tarball was unpublished), then `0.0.3` (2026-07-16, same day — republished correctly via `pnpm publish`, the last unscoped version, live until this move).

Moved into the `@johnhenry` npm scope and restarted at `0.0.0` — no functional changes in the move. The `workspace:*` publish bug can no longer recur: the monorepo has since converted to npm workspaces with real semver ranges, and releases go out via `npm publish --workspaces`. See the [root CHANGELOG](https://github.com/johnhenry/raijin/blob/main/CHANGELOG.md) for the full project history.

## License

MIT
