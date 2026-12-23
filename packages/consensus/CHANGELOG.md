# @johnhenry/raijin-consensus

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
