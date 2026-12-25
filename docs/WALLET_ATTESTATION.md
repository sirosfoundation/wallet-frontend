# Wallet Instance Attestation (WIA)

This wallet can authenticate itself to a credential issuer using a wallet-provider-signed attestation (per [draft-ietf-oauth-attestation-based-client-auth](https://www.ietf.org/archive/id/draft-ietf-oauth-attestation-based-client-auth-10.html)) instead of a pre-registered OAuth `client_id`. This lets any issuer that trusts the wallet's provider (via go-trust's PDP) accept credential requests without an admin manually registering this wallet deployment.

## Where the logic lives

The attestation primitives are transport-agnostic, in `src/lib/services/WIA.ts`:

- `requestWIA()` — signs a WIA-request PoP and calls go-wallet-backend's `/wallet-provider/wia/challenge` + `/wallet-provider/wia/generate` to obtain the WIA itself.
- `buildClientAttestationPop()` — signs the *per-flow* PoP that accompanies the WIA on the actual PAR/token request to the credential issuer's authorization server.

During issuance the engine sends a `sign_client_auth` request after resolving the issuer metadata. [The wallet](../src/hooks/useOIDFlowSignHandler.ts) uses the flow’s DPoP key for the attestation, reuses the WIA across requests and generates a new proof of possession for each request. The wallet keeps this key and the WIA across the authorization redirect.

## Audiences and client identity

| Value | What it actually is | Used as |
|-------|---------------------|---------|
| `clientId` (`params.issuer`) | The engine's resolved OAuth `client_id` for this flow — the credential issuer's registered client_id, or the wallet's `redirect_uri` for unregistered clients (`h.clientID` in `internal/engine/oid4vci.go`, OID4VCI §7.1 convention) | The WIA's `sub` claim, and the per-flow PoP's `iss` claim |
| `authorizationServerIssuer` (`params.audience`) | The credential issuer's **authorization server** issuer identifier, resolved by the engine from metadata (`h.authServerIssuer`) | The per-flow PoP's `aud` claim — it's sent *to* the AS's PAR/token endpoint |
| `walletProviderURI` (`BACKEND_URL`) | go-wallet-backend's own URL, where the `/wallet-provider/wia/*` endpoints are co-hosted | The **WIA-request** PoP's `aud` claim — a *different* PoP, sent to go-wallet-backend's own `/wallet-provider/wia/generate`, never to the credential issuer |

## Configuration

Enable `WIA_ENABLED` for best-effort attestation. If it is disabled or unavailable, the wallet can still return a DPoP proof.

The backend requires a wallet-provider signing key (`WALLET_WALLET_PROVIDER_PRIVATE_KEY_PATH` etc.) — without it the `/wallet-provider/wia/*` endpoints aren't registered — plus the WIA settings (`WALLET_WALLET_PROVIDER_WIA_*`). Crucially, `WALLET_WALLET_PROVIDER_WIA_WALLET_PROVIDER_URI` must equal the frontend's `BACKEND_URL`, since that's the `aud` the frontend puts on the WIA-request PoP. For localhost / go-trust dev, use `WALLET_WALLET_PROVIDER_WIA_MODE: ietf` (JWKS-based trust).

## Related

- SUNET/vc: `docs/TRUST_AND_IDENTITY.md`'s "Wallet Attestation" section (issuer-side verification and trust evaluation).
- developers.siros.org: [Wallet Attestation](https://developers.siros.org/docs/sirosid/trust/wallet-attestation) and the attestation-based authentication how-to guide.
