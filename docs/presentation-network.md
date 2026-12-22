# Presentation deployment

`WALLET_ENGINE_MODE` selects the engine for QR codes and links independently of the issuance connection. The browser handles matching, consent and signing in every mode.

| Mode | Routing |
| --- | --- |
| `remote` (default) | Require WMP. Route authenticated `POST /wmp` and unbuffered `GET /wmp/events` under `WALLET_ENGINE_URL` (defaults to `WALLET_BACKEND_URL`) to the Rust server. Preserve the tenant, bearer token and session header. |
| `local` | Run in the browser over the permitted HTTP routes. Binary `direct_post.cwt` requires `direct`. |
| `local-first` | Choose local if `direct` is enabled, otherwise require WMP. |

DC API and required oblivious HTTP always use the local engine. DC API replies go to the verified caller. A missing relay or key blocks oblivious HTTP. Never retry a single-use link on another engine or resend after uncertain delivery or a failed history write.

- Keep `websocket` in `ALLOWED_TRANSPORTS` (default) for issuance and renewal at `/api/v2/wallet` and authenticated `POST /proxy`. If the Rust server handles only WMP, set `WS_URL` to the issuance service. The wallet opens the socket only while issuing or renewing credentials. The proxy needs `features.proxy_enabled` and read permission. It can see proxied payloads.
- Adding `direct` prefers direct requests, exposing the user's IP and wallet origin. Configure CSP `connect-src` and CORS. With only `direct`, issuance and renewal are unavailable.
- The WMP server needs [`org.siros.wallet.presentation` v1](https://github.com/sirosfoundation/wmp/issues/108) and `transaction_data` v1 with SHA-256. It sees the VP for `direct_post` and ciphertext for `direct_post.jwt`. Keep bodies and events out of logs.
- The tenant trust service handles `POST /v1/resolve` and `POST /v1/evaluate`. Background status checks may contact issuers. The wallet verifies the selected copies again before signing.
