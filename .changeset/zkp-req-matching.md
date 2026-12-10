---
"wallet-frontend": minor
---

Match `zkp_req` credential queries: the `dcql` library cannot parse `_req` or `_req_sets`, so those queries are read by the presenter wasm — the wallet's only implementation of `zkp_req` — and the credentials that answer them reach the consent beside the ordinary matches.
