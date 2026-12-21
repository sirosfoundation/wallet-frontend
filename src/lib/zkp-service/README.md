# Wallet proofs

`ZkpService` uses the wallet-core presenter for `zkp_req` request review,
credential checks and proof generation. The worker asks the wallet to sign
the prepared bytes. Device keys stay with the WSCD. Locking or changing
accounts disposes of the worker.

## Enable experimental Longfellow v2

From the frontend root, run `pnpm wallet-prover` before `pnpm start`,
`pnpm build` or `docker build .`. For Docker, stage on the host and use the
local directory as the build context. The image build does not run Rust.

The script builds a pinned Git revision in a temporary directory. It needs
Git, tar, gzip, Python 3, Node, Clang, the core Rust toolchain with
`wasm32-unknown-unknown`, wasm-bindgen-cli 0.2.129 and Binaryen's `wasm-opt`.
To reuse local Git repositories containing the pinned commits, set
`SIROS_WALLET_CORE_DIR` and/or `LONGFELLOW_DIR`. Uncommitted edits are ignored.

Set this in the frontend environment or Docker runtime configuration.

```dotenv
ZKP_PRESENTER_URL=/wallet-prover/siros_zkp_req_wasm.js
```

Serve the generated `public/wallet-prover/` contents together on the wallet
origin. Include any deployment path prefix in the URL. Keep the module,
WASM, `systems.js` and `circuits/` in sync and allow HTTP revalidation on
upgrades. The included Nginx configuration serves the precompressed JS and
WASM from `/wallet-prover/`. For a different prefix or server, enable gzip
negotiation and keep the `application/wasm` content type. The PWA skips
precaching these assets. The catalogue advertises four
systems covering fixed and item layouts with pseudonym or age-only proofs.
Rust selects a system and verifies its compressed archive before signing.
Only the selected archive loads.

Leave the presenter URL unset to disable proofs. Existing v1 deployments
keep their v1 presenter and matching `ZKP_LONGFELLOW_URL` or `ZKP_VEGA_URL`.
Leave both artifact URLs empty for v2.

## Custom circuit storage

The default host loads from the presenter's sibling `circuits/` directory.
To use another store, pass an optional loader when constructing the host.
Return the complete compressed archive as a `Uint8Array`. The same Rust
checks apply.

```ts
const host = createZkpHost({
  moduleUrl,
  createWorker,
  loadCircuit: ({ system, file, size }) => store.read(system, file, size),
});
const service = new ZkpService({ host, artifacts: {} });
```

## Browser and verifier interoperability

Use a wallet-core checkout at the script's revision and a SIROS VC checkout
with the [v2 service test](https://github.com/sirosfoundation/siros-vc/pull/103).
Stage the prover above and run the opt-in test with the browser builds
that match the repository’s Playwright version.

```sh
export SIROS_WALLET_CORE_DIR=/path/to/siros-wallet-core
export SIROS_VC_DIR=/path/to/siros-vc
pnpm exec playwright install chromium firefox
pnpm test:e2e zkp-v2 --workers=1
```

The test uses the real worker and signer callback with a synthetic device key
and a fixed clock. It logs the browser version and elapsed time inside the page
for each presentation. The first includes worker startup. Later cases reuse the
worker. Run with `--project=chromium` or `--project=firefox` for one browser.
Each browser writes ten JSON files in its own Playwright output directory.
For a verifier replay, use VC's own pinned Go bundle as described in
`docs/verifier/NYM_AUTH_V2.md`. In a disposable VC checkout, replace only
`internal/nymauth/verifier/testdata/v2/*.json` with these files and run
`make test-nymv2`. The service test simulates issuer trust. Live issuance,
transport and hardware signing need a separate deployment check.
