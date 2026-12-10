---
"wallet-frontend": minor
---

Present a nym_auth attestation as a zero-knowledge proof: the ZKP service runs the `zkp_req` presenter in a Web Worker, the issuer-delivered seed is stored with its credential at issuance, and a `zkp_req` query is answered with a proof rather than with the mdoc disclosed.
