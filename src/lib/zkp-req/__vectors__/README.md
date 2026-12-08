# `zkp_req` request vectors

Copied verbatim from the reference implementation:
`sirosfoundation/siros-wallet-core`, `crates/siros-zkp-req/tests/vectors/request/`
(BSD-2-Clause, the same licence as this repository).

They are the conformance suite for `reviewZkpReqRequest`, so the TypeScript
reading of a `zkp_req` query answers what the Rust one answers, case for case.
Each file holds the query, the verifier's `client_metadata`, and the verdict:

```json
{
  "description": "what the case shows",
  "query": { },                  // or "query_text" for text that is not JSON
  "client_metadata": { },        // or "client_metadata_text"
  "expect": { "valid": { "options": [[0, 1], [0]], "req_sets": true } }
                                 // or { "error": "<code>", "item": n, "option": n }
}
```

**Keep them in sync.** When the draft moves, re-copy the directory rather than
editing a file here; a vector that differs from the reference is a bug in this
copy, not a local rule. The `v0_4` member some files carry is the reference
set's own note on what changed from the v0.4 vectors and is ignored here.
