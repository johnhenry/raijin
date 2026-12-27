---
"@johnhenry/raijin-core": patch
---

`checkStateStoreConformance()` no longer fails now and then in WebKit on Linux, which sometimes refuses to make an Ed25519 key ([WebKit bug 307095](https://bugs.webkit.org/show_bug.cgi?id=307095)): it asks up to five times.
