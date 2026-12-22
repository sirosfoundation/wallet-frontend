# Presentation network calls

The [web wallet](../src/hooks/useOID4VPFlow.ts) runs OpenID4VP in Rust/WASM. Rust plans the disclosure and constructs the response. The older delegated Go flow sends `flow_start` and lets the server run OpenID4VP, including optional `client_metadata_uri` retrieval. Local presentation never sends `flow_start` or fetches separate client metadata.

```mermaid
sequenceDiagram
    participant W as Local wallet
    participant V as Verifier
    participant T as Trust service
    participant I as Issuer and status services
    participant B as Wallet backend
    opt Request by reference
        W->>V: GET or POST request_uri
    end
    W->>T: Resolve if needed and evaluate verifier
    W->>W: Authenticate request and find viable plans
    opt Matching copies need status
        W->>I: GET issuer metadata and optional keys
        W->>T: Evaluate each credential signer
        W->>I: GET signed lists
    end
    W->>W: Review verified options, authenticate and recheck selection
    opt QR or link
        W->>V: POST response_uri
    end
    opt Online success
        W->>B: Save encrypted history
    end
    W->>W: Return DC API result to opener or follow approved redirect
```

**Legend** Each outward arrow denotes a logical exchange, including the reply. Self arrows are wallet actions. Optional boxes depend on the request, inventory or session. The table covers additional conditional calls.

| Stage | Calls and conditions |
| --- | --- |
| Session setup | `GET {ENGINE_URL}/status` for capabilities, cached for five minutes. Refresh a backend token with `POST /auth/token` when needed. Delegated issuance opens a socket at `wss://{engine}/api/v2/wallet?tenant_id=…` and authenticates once per connection. |
| Input | Read the wallet locally. Fetch a referenced request once by GET or form POST with `wallet_metadata`. Expect `application/oauth-authz-req+jwt` (2 MiB). By-value query parameters and DC API requests skip this. The local QR path does not accept a signed object in a `request` parameter. [DC API](../src/lib/openid-flow/platforms/dc-api/DCAPISession.ts) checks the opener via `WC_ORIGIN_CHECK` and `WC_ORIGIN_ACK`. |
| Verifier | The tenant's trust service receives `POST /v1/resolve` for DID resolution when needed and `POST /v1/evaluate` per trust decision, including unsigned origins and redirect identifiers. |
| [Status](../src/lib/wallet-core/inventory.ts) | Only SD-JWT copies in viable plans after request validation. A preselection narrows the options. Without one, several options may need checks before review. Per issuer, GET `/.well-known/jwt-vc-issuer{issuerPath}` and, for external keys, GET `jwks_uri` (1 MiB each). Verify credentials locally. POST `/v1/evaluate` per issuer signer, then GET each authenticated list URI once per signer (4 MiB). Look up indices locally. Unknown, revoked or suspended copies stay out of review. |
| [Review and signing](../src/lib/wallet-core/present.ts) | GET required transaction images (2 MiB each) for preview and again if the profile requires revalidation. After authentication recheck only approved copies. Reuse verified status within this presentation until its signed expiry or refresh deadline. Repeat the relevant checks if stale or unbounded. Failure or withdrawal stops signing. |
| [Optional proof](../src/lib/wallet-core/proofs.ts) | After approval and authentication, load same-origin `wallet-prover/{revision}/index.js`, worker, WASM and selected `circuits/` assets on demand. Matching and proving need no remote witness service. |
| Delivery | QR or link sends at most one POST to the bound `response_uri` (form data or `application/cwt`, 64 KiB reply). A held error needs explicit release. Dismissal sends nothing. DC API returns `WC_WALLET_RESPONSE` by `postMessage` to the verified opener instead of posting to a verifier. |
| [History](../src/lib/wallet-core/history.ts) | After success, store encrypted state in IndexedDB and, when online, POST `/user/session/private-data` before DC API return or redirect navigation. A version conflict may trigger a GET and merge. Never replay a presentation after a failed save or uncertain delivery. |

**Warm example** A QR with a referenced X.509 request, one verifier decision, no images or status and online history takes four logical calls. With `ALLOWED_TRANSPORTS=websocket`, the browser sends two authenticated requests to `/proxy`, one to `/v1/evaluate` and one to `/user/session/private-data`. One matching issuer, signer and status list adds three calls with inline keys or four with external keys. Unrelated credentials add zero.

## Routing and CORS

The [frontend](../src/lib/wallet-core/network.ts) uses the existing [transport permissions](../.env.template) to route the [WASM HTTP callback](../src/lib/wallet-core/load.ts). `TRANSPORT_PREFERENCE` controls issuance. External presentation requests require HTTPS, disallow redirects and time out after 10 seconds.

| `ALLOWED_TRANSPORTS` | Wallet HTTP |
| --- | --- |
| `websocket,direct` | The template prefers CORS. The authenticated proxy can carry compatible requests when direct access fails. |
| `websocket` | Use the authenticated [backend proxy](../src/lib/wallet-core/proxy.ts). Local presentation needs no socket. |
| `direct` | Contact the destination directly. No proxy fallback. |

A wallet requiring oblivious transport uses its configured relay exclusively. Missing keys or a relay failure stop the request.

Direct requests expose the client IP and require both the wallet's `connect-src` policy and the destination's CORS policy to permit access. Binary CWT submissions require this route.

Before a form POST, the wallet checks CORS with a bodyless HEAD. Single-use request and offer URLs use OPTIONS. A failed check can select the proxy before sending the payload. Ordinary GETs can switch if the browser cannot read the response. A dispatched POST or single-use request is never replayed.

After a failed check or eligible GET and a successful proxy response, the wallet skips that check for five minutes. It remembers the origin, path, method and check in memory for the current account and tenant. Reloading, signing out or changing accounts clears this state.

The backend's `POST /proxy` requires `features.proxy_enabled` and a token with read permission. The backend sees the request, including approved disclosures. Wallet authorization and tenant headers stay on the outer request. The proxy preserves signed JWTs and form data, re-encodes JSON and only returns raw binary images for recognized file extensions.
