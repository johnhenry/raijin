# @johnhenry/raijin-consensus

## 0.3.0

### Minor Changes

- 92f73ee: Fix a fork after a view change (#68): VIEW-CHANGE carries the sender's prepared certificate, the new leader must re-propose the one from the highest view, followers verify that it did, and a validator that asked to leave a view no longer votes in it.

  Breaking wire change: old and new nodes cannot share a network, so upgrade every validator together. Blocks whose `txRoot` does not match their transactions are now refused.
