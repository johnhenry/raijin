---
"@johnhenry/raijin-validator": minor
---

A validator that crashed between its state store and checkpoint writes can now recover without giving up its votes ([#75](https://github.com/johnhenry/raijin/issues/75)).

- When the checkpoint does not match the store, `ready()` no longer rejects. The node keeps the votes and starts with the new `needsSync` set (`needsSyncReason` says why): it does not vote, propose or export its state until `importSyncState`/`syncFrom` has made the two agree again. Check `needsSync` after `ready()`. With a store that cannot import state, `ready()` still rejects.
- `importSyncState` writes the checkpoint right after the imported state is durable, instead of at the next vote or final block.
- `BlockProducer` takes an optional `canPropose`.
