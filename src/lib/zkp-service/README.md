# The ZKP service

The wallet's side of a `zkp_req` presentation: a nym_auth attestation proven
rather than disclosed.

Every protocol rule lives in the presenter wasm, built from
`siros-wallet-core/proving/siros-zkp-req-wasm`. This service is the host around
it — it loads the module and the circuit artifacts, runs the presenter's chain
in order, and keeps the heavy work off the main thread.

```text
prepare → dataToSign → (the WSCD signs) → job → prove → assemble
```

The chain is split where the device key is. `dataToSign` comes out, a signature
goes back in, and the key never reaches the service: in the browser the proof
runs in a Worker while the key stays with the WSCD on the main thread.

## The pieces

| File | What it is |
| --- | --- |
| `types.ts` | the request facts, the host seam, the refusal shape |
| `presenterModule.ts` | the module's surface, and the loader that instantiates it once |
| `chain.ts` | the two halves of the presenter's chain, in one place |
| `resources.ts` | the circuit artifacts, fetched once per URL |
| `hosts/ZkpWorkerHost.ts` | the browser's host: the presenter in a Worker |
| `hosts/ZkpInPageHost.ts` | the fallback: the presenter on the main thread |
| `worker.ts` | what runs inside the Worker |
| `ZkpService.ts` | the one object the app asks |

## Configuration

`ZKP_PRESENTER_URL` is the wasm module, `ZKP_LONGFELLOW_URL` and `ZKP_VEGA_URL`
are the circuit artifacts. Nothing is bundled: the artifacts are tens of
megabytes, pinned by digest, fetched by
`siros-wallet-core/proving/scripts/fetch-artifacts.sh`, and served by the
deployment. Unset, `useZkpService()` answers `null` and a wallet simply cannot
make a zero-knowledge presentation — it refuses those and nothing else.

## One module, one implementation

`reviewZkpReqRequest`, `seedCommits` and `credentialUsable` are routed through
the same host as the proof, so the wasm is instantiated once per wallet rather
than once per thread with a question — and so the wallet keeps no second
implementation of any `zkp_req` rule. That was the deliberate choice over
reading the protocol in TypeScript.

## The native wrapper

A third host. `ZkpHost` is its contract and `createZkpHost` is where it would be
chosen; the wrapper's side of the protocol does not exist yet, so neither does
the host.
