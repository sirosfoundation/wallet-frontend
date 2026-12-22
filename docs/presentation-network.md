# Presentation network calls

The [web wallet](../src/hooks/useOID4VPFlow.ts) uses the same Rust/WASM wallet
for local and remote presentation. The [WMP adapter](../src/lib/wallet-core/wmp.ts)
can delegate the two verifier calls. Credential matching, review, authentication,
proofs, keys and response encryption stay in the wallet.

```mermaid
sequenceDiagram
    participant W as Wallet · React and WASM
    participant R as Rust WMP server
    participant V as Verifier
    participant T as Trust and status services
    participant B as Go backend
    alt Remote QR or link
        W->>R: Negotiate session, open events, start link
        R->>V: Retrieve referenced request once
        R->>T: Evaluate verifier
        R->>W: Permit, match, original signed request and transaction entries
    else Local QR or link
        W->>V: Retrieve referenced request once
    else DC API
        W->>W: Read request and verified origin
    end
    W->>T: Check verifier and relevant credential status
    opt Remote
        W->>R: Report satisfiability
        R->>W: Await consent
    end
    W->>W: Review choices, disclosures and transaction terms
    opt Remote
        W->>R: Consent and query IDs
        R->>W: Sign prompt
        W->>W: Check against approved request and parent flow
    end
    W->>W: Authenticate, recheck, sign or prove and seal if required
    alt Remote
        W->>R: Approved VP or sealed JWE
        R->>V: POST response once
        R->>W: Completion and optional redirect
    else Local QR or link
        W->>V: POST response once
    end
    opt Online success
        W->>B: Save encrypted history
    end
    W->>W: DC API return or validated redirect
```

**Legend** Arrows between participants include the reply. Self arrows are wallet operations. Branches show the successful paths. A request supplied in full skips retrieval.

## Remote routing

Route authenticated `POST /wmp` and unbuffered `GET /wmp/events` under
`WALLET_ENGINE_URL` (defaults to the backend URL) to the Rust server. Preserve
the bearer token, tenant, session header and event stream. Allow the frontend
origin and headers when deployed on another origin. Keep issuance on its
existing transport, including `/api/v2/wallet` for WebSocket deployments.
The Go backend continues to handle login, synchronization and storage.

The wallet and server must negotiate `org.siros.wallet.presentation` v1
and `transaction_data` v1 with SHA-256 before sending the link.
This temporary [WMP #108](https://github.com/sirosfoundation/wmp/issues/108)
workaround supplies the original signed request once, before review.
Keep request bodies and event contents out of logs. The orchestrator sees
the request and the approved VP for `direct_post`. For `direct_post.jwt`
it forwards ciphertext sealed by the wallet. Neither verifier call uses
`/proxy`. A changed request, expired session, disconnect or failed proof
stops the flow. There is no replay or switch to another route after start.

## Calls by stage

| Stage | Calls and conditions |
| --- | --- |
| Session | Refresh the token with `POST /auth/token` when needed. One WMP session per presentation. A successful exchange uses a session create, an SSE stream, a flow start, match completion, consent action, sign completion and session close. |
| Input | Read the wallet locally. Fetch a referenced request once by GET or form POST with `wallet_metadata`. Expect `application/oauth-authz-req+jwt` (2 MiB). By-value query parameters and DC API requests skip this. The local QR path does not accept a signed object in a `request` parameter. [DC API](../src/lib/openid-flow/platforms/dc-api/DCAPISession.ts) checks the opener via `WC_ORIGIN_CHECK` and `WC_ORIGIN_ACK`. |
| Verifier | The tenant's trust service receives `POST /v1/resolve` for DID resolution when needed and `POST /v1/evaluate` per trust decision, including unsigned origins and redirect identifiers. |
| [Status](../src/lib/wallet-core/inventory.ts) | Only SD-JWT copies in viable plans after request validation. A preselection narrows the options. Without one, several options may need checks before review. Per issuer, GET `/.well-known/jwt-vc-issuer{issuerPath}` and, for external keys, GET `jwks_uri` (1 MiB each). Verify credentials locally. POST `/v1/evaluate` per issuer signer, then GET each authenticated list URI once per signer (4 MiB). Look up indices locally. Unknown, revoked or suspended copies stay out of review. |
| [Review and signing](../src/lib/wallet-core/present.ts) | GET required transaction images (2 MiB each) for preview and again if the profile requires revalidation. After authentication recheck only approved copies. Reuse verified status within this presentation until its signed expiry or refresh deadline. Repeat the relevant checks if stale or unbounded. Failure or withdrawal stops signing. |
| [Optional proof](../src/lib/wallet-core/proofs.ts) | After approval and authentication, load same-origin `wallet-prover/{revision}/index.js`, worker, WASM and selected `circuits/` assets on demand. Matching and proving need no remote witness service. |
| Delivery | QR or link sends at most one POST to the bound `response_uri` (form data or `application/cwt`, 64 KiB reply). A held error needs explicit release. Dismissal sends nothing. DC API returns `WC_WALLET_RESPONSE` by `postMessage` to the verified opener instead of posting to a verifier. |
| [History](../src/lib/wallet-core/history.ts) | After success, store encrypted state in IndexedDB and, when online, POST `/user/session/private-data` before DC API return or redirect navigation. A version conflict may trigger a GET and merge. Never replay a presentation after a failed save or uncertain delivery. |

## Routing and CORS

The existing [transport configuration](../.env.template) applies to both presentation and issuance.
The first permitted preference selects how to begin a QR or link. DC API always runs locally.

| Allowed and preferred | QR or link | Remaining wallet HTTP |
| --- | --- | --- |
| Both, `websocket` first | Try WMP over HTTP/SSE. A missing route (404, 405, 501) or unsupported capability permits local processing before the link is sent. Authentication and other errors stop. | CORS first, then the authenticated proxy when compatible. |
| Both, `direct` first | Local | CORS first, then the authenticated proxy when compatible. |
| Only `websocket` | WMP required | Authenticated proxy |
| Only `direct` | Local | Direct only |

Choose `direct` first for binary CWT. A reference can conceal the response mode until
retrieval. The WMP server cannot relay CWT and the wallet will not fetch the link again.

A wallet requiring oblivious transport runs locally and uses its configured relay exclusively. Missing keys or a relay failure stop the request.

Direct requests expose the client IP and require both the wallet's `connect-src` policy and the destination's CORS policy to permit access. Binary CWT submissions require this route.

Before a form POST, the wallet checks CORS with a bodyless HEAD. Single-use request and offer URLs use OPTIONS. A failed check can select the proxy before sending the payload. Ordinary GETs can switch if the browser cannot read the response. A dispatched POST or single-use request is never replayed.

After a failed check or eligible GET and a successful proxy response, the wallet skips that check for five minutes. It remembers the origin, path, method and check in memory for the current account and tenant. Reloading, signing out or changing accounts clears this state.

The backend's `POST /proxy` requires `features.proxy_enabled` and a token with read permission. The backend sees the request, including approved disclosures. Wallet authorization and tenant headers stay on the outer request. The proxy preserves signed JWTs and form data, re-encodes JSON and only returns raw binary images for recognized file extensions.
