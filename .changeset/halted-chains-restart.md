---
"@johnhenry/raijin-consensus": minor
"@johnhenry/raijin-validator": minor
---

A chain that has halted because more than `f` validators are gone for good can be restarted without them ([#78](https://github.com/johnhenry/raijin/issues/78)).

- New start-time option `unsafeDiscardVotesAtHeight` on `PBFTConfig` and `ValidatorNodeConfig`: a node that starts with that block undecided ignores votes it recorded under another validator set, keeps its last final block, and uses the configured validators at once. **Unsafe:** it can fork the chain if a removed validator had already finalized that block. There is no such option for a running node.
- New `PBFTConsensus.votesDiscarded` tells whether it did.
- With the option set, `ValidatorNodeConfig.validators` may differ from `genesis.validators`, and replaces them.
- The validator README has the recovery procedure, including how to find out whether that block may be final elsewhere and what to do then.

Nothing changes without the option.
