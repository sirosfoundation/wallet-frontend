# `zkp_req`

A `zkp_req` Credential Query asks the wallet to **prove** something about a
credential rather than disclose claims from it: a pseudonym derived from an
issuer-committed seed, an age predicate. It carries `_req` (the functions to
evaluate) and `_req_sets` (the combinations the verifier accepts) where an
ordinary DCQL query carries `claims`, and the `dcql` library parses neither.

This module is the request half: reading such a query, and saying which stored
credentials answer it. Proving is the presenter's job, not this module's.

```ts
const review = reviewZkpReqRequest(credentialQuery, clientMetadata);
if (review.outcome === 'refused') {
  // review.refusal.code is what the verifier is told (zkp_req, Section 5)
} else {
  const answers = matchZkpReqQuery(review.query, candidates);
}
```

## Where the rules come from

`siros-wallet-core/docs/zkp_req_request.md` (draft 0.1), and the reference
implementation in its `crates/siros-zkp-req`. The 49 vectors in `__vectors__`
are copied from that crate's own test suite, so the two implementations answer
every case the same way. **They are the contract**: change the reading, and the
vectors say whether it still agrees with the reference.

## Why this exists in TypeScript at all

The same reading already exists in Rust and compiles to wasm. Whether this
wallet should call that instead of keeping a second implementation is an open
decision — the two are deliberately interchangeable behind
`reviewZkpReqRequest`, and the vectors are the same either way. The wasm route
is proposed in sirosfoundation/siros-wallet-core; if it lands, this module's
body is replaced by a call into it and its tests stay as they are.
