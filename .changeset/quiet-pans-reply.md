---
"@johnhenry/raijin-mempool": patch
"@johnhenry/raijin-consensus": patch
"@johnhenry/raijin-validator": patch
---

- **Mempool:** two concurrent `submit` calls for one sender and nonce no longer both succeed. The second to finish verification is dropped as `'duplicate'`.
- **Consensus:** `seedFinalized` (and so `ValidatorNode.importSyncState`) now drops a round still deciding that height or an earlier one, instead of throwing "refusing to apply block" when its COMMIT quorum arrives ([#76](https://github.com/johnhenry/raijin/issues/76)).
- README corrections: the default fee bytes and ordering, the validator's member table, and JSON transport advice.
