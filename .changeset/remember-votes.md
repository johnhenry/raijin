---
"@johnhenry/raijin-consensus": minor
"@johnhenry/raijin-validator": minor
---

Fix two ways honest validators could finalize different blocks at one height ([#69](https://github.com/johnhenry/raijin/issues/69)).

- **Restarts.** A validator saves its votes before sending them, and does not contradict them after a restart. `ValidatorNode` keeps them in its `checkpoint`; without one, a restarted validator still counts as faulty. Direct users of `PBFTConsensus` can pass a `voteStore`, and then call `restore()` before `start()`.
- **Validator-set changes.** `PBFTConsensus` uses a changed `ValidatorSet` only once its next block is final, not in the middle of a round.

`CheckpointStore.save` is now called before every vote as well as for every finalized block, and a vote is not sent if it rejects. Existing checkpoints still load, but 0.3.0 cannot read every new one. The wire format is unchanged.
