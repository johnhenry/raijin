---
"@johnhenry/raijin-consensus": patch
---

- An engine whose `identity` is not in the validator set (for example a removed validator) no longer counts its own votes. Before, one validator vote fewer than a quorum was enough for it to finalize a block or enter a view locally. It now sends no votes and follows the others.
- The engine keeps a fixed number of messages per validator, however many it signs: its highest `view-change`, one `prepare` and one `commit` for the round being decided, and the same for up to two rounds it has not reached yet. It holds one early proposal in all. Before, a single validator could make the others' memory grow without limit. While a block is being decided, votes for any other block are ignored; they never counted toward it.
- When the validator set changes, votes collected under the old set are dropped in `seedFinalized` too.

No wire or API change: old and new validators can share a network.
