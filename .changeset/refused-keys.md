---
"@johnhenry/raijin-sdk": patch
---

WebKit on Linux sometimes refuses to make an Ed25519 key ([WebKit bug 307095](https://bugs.webkit.org/show_bug.cgi?id=307095)); `Wallet.generate()` now asks up to five times.
