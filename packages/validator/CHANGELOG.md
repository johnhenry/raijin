# @johnhenry/raijin-validator

## 0.6.0

### Minor Changes

- 140d3e9: Needs Node 26 or newer. In browsers nothing changes.

### Patch Changes

- Updated dependencies [140d3e9]
  - @johnhenry/raijin-core@0.3.0
  - @johnhenry/raijin-consensus@0.6.0
  - @johnhenry/raijin-mempool@0.2.0

## 0.5.0

### Minor Changes

- 41c4140: A chain that has halted because more than `f` validators are gone for good can be restarted without them ([#78](https://github.com/johnhenry/raijin/issues/78)).

  - New start-time option `unsafeDiscardVotesAtHeight` on `PBFTConfig` and `ValidatorNodeConfig`: a node that starts with that block undecided ignores votes it recorded under another validator set, keeps its last final block, and uses the configured validators at once. **Unsafe:** it can fork the chain if a removed validator had already finalized that block. There is no such option for a running node.
  - New `PBFTConsensus.votesDiscarded` tells whether it did.
  - With the option set, `ValidatorNodeConfig.validators` may differ from `genesis.validators`, and replaces them.
  - The validator README has the recovery procedure, including how to find out whether that block may be final elsewhere and what to do then.

  Nothing changes without the option.

- 50d1e36: A validator that crashed between its state store and checkpoint writes can now recover without giving up its votes ([#75](https://github.com/johnhenry/raijin/issues/75)).

  - When the checkpoint does not match the store, `ready()` no longer rejects. The node keeps the votes and starts with the new `needsSync` set (`needsSyncReason` says why): it does not vote, propose or export its state until `importSyncState`/`syncFrom` has made the two agree again. Check `needsSync` after `ready()`. With a store that cannot import state, `ready()` still rejects.
  - `importSyncState` writes the checkpoint right after the imported state is durable, instead of at the next vote or final block.
  - `BlockProducer` takes an optional `canPropose`.

### Patch Changes

- e080d03: A restart whose checkpoint has no final block yet, over a state store that is no longer at the genesis state, is now detected like a mismatch at later blocks. Before, a crash between the state store and checkpoint writes of block 1 went unnoticed and the node numbered from genesis on a store that already held block 1. Only checked when a `genesis` is configured.
- fdaf4be: - **Mempool:** two concurrent `submit` calls for one sender and nonce no longer both succeed. The second to finish verification is dropped as `'duplicate'`.
  - **Consensus:** `seedFinalized` (and so `ValidatorNode.importSyncState`) now drops a round still deciding that height or an earlier one, instead of throwing "refusing to apply block" when its COMMIT quorum arrives ([#76](https://github.com/johnhenry/raijin/issues/76)).
  - README corrections: the default fee bytes and ordering, the validator's member table, and JSON transport advice.
- Updated dependencies [41c4140]
- Updated dependencies [db32f32]
- Updated dependencies [7f2116c]
- Updated dependencies [fdaf4be]
  - @johnhenry/raijin-consensus@0.5.0
  - @johnhenry/raijin-mempool@0.1.2

## 0.4.0

### Minor Changes

- 707f1dd: Fix two ways honest validators could finalize different blocks at one height ([#69](https://github.com/johnhenry/raijin/issues/69)).

  - **Restarts.** A validator saves its votes before sending them, and does not contradict them after a restart. `ValidatorNode` keeps them in its `checkpoint`; without one, a restarted validator still counts as faulty. Direct users of `PBFTConsensus` can pass a `voteStore`, and then call `restore()` before `start()`.
  - **Validator-set changes.** `PBFTConsensus` uses a changed `ValidatorSet` only once its next block is final, not in the middle of a round.

  `CheckpointStore.save` is now called before every vote as well as for every finalized block, and a vote is not sent if it rejects. Existing checkpoints still load, but 0.3.0 cannot read every new one. The wire format is unchanged.

### Patch Changes

- Updated dependencies [707f1dd]
  - @johnhenry/raijin-consensus@0.4.0

## 0.3.0

### Minor Changes

- c68df97: Move to `@johnhenry/raijin-consensus` 0.3.0, which fixes a fork after a view change (#68) and changes the wire format. Validators on 0.2.x and 0.3.x cannot share a network, so upgrade every validator together.

### Patch Changes

- Updated dependencies [92f73ee]
  - @johnhenry/raijin-consensus@0.3.0
