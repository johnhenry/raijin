---
"@johnhenry/raijin-consensus": minor
---

Validators left in different views by a validator-set change can agree on a view again ([#74](https://github.com/johnhenry/raijin/issues/74)). Before, each kept asking for the view after its own, no request reached a quorum, and the chain stopped for good.

**Behaviour change:** on `f + 1` verified `view-change` messages for views above its own, a validator now sends its own `view-change` for the smallest of those views, without waiting for its timer. This is PBFT's liveness rule and applies to every view change, so views can change sooner than `viewTimeout` and can skip numbers. It then takes no part in any view before the one it asked for. There is no option for the old behaviour; to keep it, stay on the previous version. No wire or signature change, so old and new validators can share a network, but stalled ones only recover once enough of them have upgraded.

If other validators are offline at the same time, recovery may have to wait until they are back.
