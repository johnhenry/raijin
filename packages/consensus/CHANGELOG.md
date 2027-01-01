# @johnhenry/raijin-consensus

## 0.6.0

### Minor Changes

- 140d3e9: Needs Node 26 or newer. In browsers nothing changes.

### Patch Changes

- Updated dependencies [140d3e9]
  - @johnhenry/raijin-core@0.3.0

## 0.5.0

### Minor Changes

- 41c4140: A chain that has halted because more than `f` validators are gone for good can be restarted without them ([#78](https://github.com/johnhenry/raijin/issues/78)).

  - New start-time option `unsafeDiscardVotesAtHeight` on `PBFTConfig` and `ValidatorNodeConfig`: a node that starts with that block undecided ignores votes it recorded under another validator set, keeps its last final block, and uses the configured validators at once. **Unsafe:** it can fork the chain if a removed validator had already finalized that block. There is no such option for a running node.
  - New `PBFTConsensus.votesDiscarded` tells whether it did.
  - With the option set, `ValidatorNodeConfig.validators` may differ from `genesis.validators`, and replaces them.
  - The validator README has the recovery procedure, including how to find out whether that block may be final elsewhere and what to do then.

  Nothing changes without the option.

- db32f32: Validators left in different views by a validator-set change can agree on a view again ([#74](https://github.com/johnhenry/raijin/issues/74)). Before, each kept asking for the view after its own, no request reached a quorum, and the chain stopped for good.

  **Behaviour change:** on `f + 1` verified `view-change` messages for views above its own, a validator now sends its own `view-change` for the smallest of those views, without waiting for its timer. This is PBFT's liveness rule and applies to every view change, so views can change sooner than `viewTimeout` and can skip numbers. It then takes no part in any view before the one it asked for. There is no option for the old behaviour; to keep it, stay on the previous version. No wire or signature change, so old and new validators can share a network, but stalled ones only recover once enough of them have upgraded.

  If other validators are offline at the same time, recovery may have to wait until they are back.

### Patch Changes

- 7f2116c: - An engine whose `identity` is not in the validator set (for example a removed validator) no longer counts its own votes. Before, one validator vote fewer than a quorum was enough for it to finalize a block or enter a view locally. It now sends no votes and follows the others.

  - The engine keeps a fixed number of messages per validator, however many it signs: its highest `view-change`, one `prepare` and one `commit` for the round being decided, and the same for up to two rounds it has not reached yet. It holds one early proposal in all. Before, a single validator could make the others' memory grow without limit. While a block is being decided, votes for any other block are ignored; they never counted toward it.
  - When the validator set changes, votes collected under the old set are dropped in `seedFinalized` too.

  No wire or API change: old and new validators can share a network.

- fdaf4be: - **Mempool:** two concurrent `submit` calls for one sender and nonce no longer both succeed. The second to finish verification is dropped as `'duplicate'`.
  - **Consensus:** `seedFinalized` (and so `ValidatorNode.importSyncState`) now drops a round still deciding that height or an earlier one, instead of throwing "refusing to apply block" when its COMMIT quorum arrives ([#76](https://github.com/johnhenry/raijin/issues/76)).
  - README corrections: the default fee bytes and ordering, the validator's member table, and JSON transport advice.

## 0.4.0

### Minor Changes

- 707f1dd: Fix two ways honest validators could finalize different blocks at one height ([#69](https://github.com/johnhenry/raijin/issues/69)).

  - **Restarts.** A validator saves its votes before sending them, and does not contradict them after a restart. `ValidatorNode` keeps them in its `checkpoint`; without one, a restarted validator still counts as faulty. Direct users of `PBFTConsensus` can pass a `voteStore`, and then call `restore()` before `start()`.
  - **Validator-set changes.** `PBFTConsensus` uses a changed `ValidatorSet` only once its next block is final, not in the middle of a round.

  `CheckpointStore.save` is now called before every vote as well as for every finalized block, and a vote is not sent if it rejects. Existing checkpoints still load, but 0.3.0 cannot read every new one. The wire format is unchanged.

## 0.3.0

### Minor Changes

- 92f73ee: Fix a fork after a view change (#68): VIEW-CHANGE carries the sender's prepared certificate, the new leader must re-propose the one from the highest view, followers verify that it did, and a validator that asked to leave a view no longer votes in it.

  Breaking wire change: old and new nodes cannot share a network, so upgrade every validator together. Blocks whose `txRoot` does not match their transactions are now refused.
