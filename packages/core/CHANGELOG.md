# @johnhenry/raijin-core

## 0.3.0

### Minor Changes

- 140d3e9: Needs Node 26 or newer. In browsers nothing changes.

## 0.2.1

### Patch Changes

- 7352fd3: `checkStateStoreConformance()` no longer fails now and then in WebKit on Linux, which sometimes refuses to make an Ed25519 key ([WebKit bug 307095](https://bugs.webkit.org/show_bug.cgi?id=307095)): it asks up to five times.
