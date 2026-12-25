# Presentation deployment

`WALLET_ENGINE_MODE` selects the engine for QR codes and links independently of the issuance connection. The browser handles matching, consent and signing in every mode.

| Mode | Routing |
| --- | --- |
| `remote` (default) | Require WMP. Route authenticated `POST /wmp` and unbuffered `GET /wmp/events` under `WALLET_ENGINE_URL` (defaults to `WALLET_BACKEND_URL`) to the Rust server. Preserve the tenant, bearer token and session header. |
| `local` | Require `direct` and verifier CORS support for browser delivery, including binary `direct_post.cwt`. |
| `local-first` | Choose local if `direct` is enabled, otherwise require WMP. |

DC API and required oblivious HTTP always use the local engine. DC API replies go to the verified caller. A missing relay or key blocks oblivious HTTP. Never retry a single-use link on another engine or resend after uncertain delivery or a failed history write.

- Keep `websocket` in `ALLOWED_TRANSPORTS` (default) for issuance and renewal at `/api/v2/wallet`. If the Rust server handles only WMP, set `WS_URL` to the issuance service. The wallet opens the socket only while issuing or renewing credentials. Presentations never use the generic HTTP proxy.
- Enabling `direct` permits direct requests, exposing the user's IP and wallet origin. Configure CSP `connect-src` and CORS. With only `direct`, issuance and renewal are unavailable.
- When WMP runs on a separate origin, set `ENGINE_WALLET_ORIGINS` on the Rust server to the exact browser origins, comma-separated without paths (for example `https://id.example.org`). The default is same-origin only. The verifier need not permit browser requests when WMP handles the link.
- The WMP server needs [`org.siros.wallet.presentation` v1](https://github.com/sirosfoundation/wmp/issues/108) and `transaction_data` v1 with SHA-256. It sees the VP for `direct_post` and ciphertext for `direct_post.jwt`. Keep bodies and events out of logs.
- The tenant trust service handles `POST /v1/resolve` and `POST /v1/evaluate`. Issuer status lists still require a permitted wallet connection. For direct checks, the issuer must allow browser CORS. The wallet stops if it cannot verify a required status before signing.
