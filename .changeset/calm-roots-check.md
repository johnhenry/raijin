---
"@johnhenry/raijin-validator": patch
---

A restart whose checkpoint has no final block yet, over a state store that is no longer at the genesis state, is now refused: `ready()` rejects with the same "does not match the state store" error as for later blocks. Before, a crash between the state store and checkpoint writes of block 1 went unnoticed and the node numbered from genesis on a store that already held block 1. Only checked when a `genesis` is configured.
