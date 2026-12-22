# Presentation network calls

The [wallet](../src/lib/wallet-core/WalletCore.ts) uses the same account session
for local and remote presentations. The browser handles credential matching,
selection, consent, authentication, signing, proof generation and encryption.
The engine mode decides who retrieves the verifier's request and delivers the answer.

## Choose a presentation engine

Set [`WALLET_ENGINE_MODE`](../.env.template) independently of `TRANSPORT_PREFERENCE`.

| Mode | QR codes and links |
| --- | --- |
| `remote` (default) | Require a WMP session. Stop if the engine or required capabilities are unavailable. |
| `local` | Run in the browser over the permitted HTTP routes, including the authenticated proxy when direct HTTP is disabled. |
| `local-first` | Choose local when `direct` is enabled. Otherwise require WMP. Decide before sending a link. |

Two cases always run locally.

- [Digital Credentials API](../src/lib/openid-flow/platforms/dc-api/DCAPISession.ts) requests use the verified opener or native caller origin. The answer returns to the same caller.
- Wallets requiring oblivious HTTP use their configured relay. Missing keys or a relay failure stop the operation.

For binary `direct_post.cwt`, choose `local` and enable `direct`. WMP and the
text proxy cannot relay this format. A referenced request can conceal the
response format until retrieval. The wallet never fetches a single-use link
again to switch engines.

Issuance uses the existing WebSocket connection. Keep `websocket` in
`ALLOWED_TRANSPORTS` and route `/api/v2/wallet` to the issuance service.

## Deploy WMP

Route authenticated `POST /wmp` and unbuffered `GET /wmp/events` under
`WALLET_ENGINE_URL` (defaults to `WALLET_BACKEND_URL`) to the Rust server.
Preserve the bearer token, tenant, session header and event stream. Allow the
frontend origin and headers on cross-origin deployments. Keep request bodies
and events out of logs.

1. The SDK opens one session. Before sending the link it negotiates
   `org.siros.wallet.presentation` v1 and `transaction_data` v1 with SHA-256.
   The temporary [WMP extension](https://github.com/sirosfoundation/wmp/issues/108)
   supplies the original signed request for local verification.
2. The server retrieves any referenced request once and evaluates the verifier.
   The wallet checks the session, parent flow and verifier decision before matching.
3. The wallet reports satisfiability, then sends approved query IDs. It compares
   the sign prompt with the approved request before authentication.
4. The server receives the approved VP for `direct_post` or the wallet's sealed
   ciphertext for `direct_post.jwt`. It submits once and returns the result and
   any redirect. A disconnect or changed prompt ends the operation.

## Configure browser HTTP

The [network adapter](../src/lib/wallet-core/network.ts) supplies session and
transport settings to the SDK. These routes cover local verifier calls, status
checks and other HTTP resources needed by the wallet.

| `ALLOWED_TRANSPORTS` | HTTP route |
| --- | --- |
| `websocket` (default) | Authenticated `POST /proxy` |
| `direct` | Direct browser requests only. Issuance is unavailable. |
| `websocket,direct` | Direct first, with the proxy available for compatible requests. |

Direct requests expose the client IP and wallet origin. Configure the wallet's
`connect-src` policy and the destination's CORS policy accordingly. The proxy
requires `features.proxy_enabled` and a token with read permission. The backend
can see the proxied payload. Wallet authorization and tenant headers stay on the
outer request.

With both routes enabled, the SDK probes before sending a form POST or fetching
a single-use request. It uses HEAD for forms and OPTIONS for single-use URLs.
An unreadable probe or ordinary public GET can select the proxy. The SDK never
replays a dispatched POST or a single-use GET. A successful proxy response
after a failed check creates a five-minute routing hint for the current account
and tenant. The hint excludes query strings, headers and bodies.

## Trust, status and history

- The tenant's trust service receives `POST /v1/resolve` for DID resolution and
  `POST /v1/evaluate` for policy decisions. Wallet authorization stays on the
  backend connection.
- [Status checks](../src/lib/wallet-core/inventory.ts) can retrieve issuer metadata,
  keys and authenticated status lists. The wallet checks list indices locally
  and rechecks the approved copies before signing.
- A transaction may require remote images. The optional [proof worker](../src/lib/wallet-core/proofs.ts)
  and circuits load from the wallet origin after approval and authentication.
- After delivery, [history](../src/lib/wallet-core/history.ts) records the used
  copies under one transaction without storing disclosed claims. Encrypted
  changes sync with the backend. A history write failure or uncertain delivery
  must never trigger resubmission.
