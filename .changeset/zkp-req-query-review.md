---
"wallet-frontend": minor
---

Read `zkp_req` credential queries: a `zkp_req` query carries `_req` and `_req_sets` in place of DCQL's `claims`, which the `dcql` library does not parse, so the wallet could neither judge such a request nor tell which of its credentials answers one.
