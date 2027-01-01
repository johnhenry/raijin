# @johnhenry/raijin-mempool

## 0.2.0

### Minor Changes

- 140d3e9: Needs Node 26 or newer. In browsers nothing changes.

### Patch Changes

- Updated dependencies [140d3e9]
  - @johnhenry/raijin-core@0.3.0

## 0.1.2

### Patch Changes

- fdaf4be: - **Mempool:** two concurrent `submit` calls for one sender and nonce no longer both succeed. The second to finish verification is dropped as `'duplicate'`.
  - **Consensus:** `seedFinalized` (and so `ValidatorNode.importSyncState`) now drops a round still deciding that height or an earlier one, instead of throwing "refusing to apply block" when its COMMIT quorum arrives ([#76](https://github.com/johnhenry/raijin/issues/76)).
  - README corrections: the default fee bytes and ordering, the validator's member table, and JSON transport advice.
