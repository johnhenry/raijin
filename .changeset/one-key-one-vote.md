---
"@johnhenry/raijin-consensus": patch
---

- An engine whose `identity` is not in the validator set (for example a removed validator) no longer counts its own votes. Before, one validator vote fewer than a quorum was enough for it to finalize a block or enter a view locally. It now sends no votes and follows the others.
- Only the highest `view-change` of each validator is kept. Before, one validator could fill the others' memory with signed requests for ever more views.
