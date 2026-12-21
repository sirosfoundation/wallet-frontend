/**
 * The ZKP service: the wallet's side of a `zkp_req` presentation.
 *
 * Every protocol rule lives in the presenter wasm
 * (`siros-wallet-core`, `proving/siros-zkp-req-wasm`); this service is the
 * host around it. It loads the module and the circuit artifacts, runs the
 * presenter's chain in the right order, and hands the heavy steps to a host
 * that can afford them — a Web Worker in the browser, the native wrapper on a
 * phone.
 *
 * The chain, as the presenter defines it:
 *
 * ```text
 * prepare → dataToSign → (the WSCD signs) → job → prove → assemble
 * ```
 *
 * The device key never crosses into the service: `dataToSign` comes out, a
 * signature goes back in, and the key stays where it already lives.
 */

import type { StatelessExport } from './workerProtocol';

/** The `verifier_id` forms `zkp_req` defines. */
export type VerifierIdForm = 'x509_san_dns' | 'semantic';

/**
 * The request-side facts: what the verifier asked and over which channel.
 *
 * They are the engine's verified facts, in the sense the presenter's own
 * documentation uses — whoever validated the request supplies them, and the
 * presenter trusts them because they were checked before they arrived.
 */
export interface ZkpQueryFacts {
	/** Verified request object client_id. DC API binds the origin separately. */
	clientId?: string;
	/** The verifier's `zkp_req` credential query. */
	query: unknown;
	/** The `client_metadata` the request carried. */
	clientMetadata: unknown;
	/**
	 * The rulebook registry entry to compose through. Absent selects the
	 * default (`config nym_auth`), which is what a caller should want.
	 */
	rulebook?: string;
}

/**
 * The facts in full, once the channel is settled.
 *
 * The channel's half is added later than the query's on purpose: the handover
 * binds the response URI, the nonce and the verifier's response-encryption key,
 * and those are only final at the signing step. Binding a proof to a channel
 * guessed at selection time would be binding it to the wrong one.
 */
export interface ZkpRequestFacts extends ZkpQueryFacts {
	/** Omit for v2. Rust selects a circuit from the query and the actual credential. */
	system?: string;
	/** The channel's `Handover`, CBOR (OpenID4VP 1.0, B.2.6). */
	handover: Uint8Array;
	verifierIdForm: VerifierIdForm;
	verifierId: string;
}

/** Everything the presenter needs to answer one `zkp_req` query. */
export interface ZkpPresentationRequest extends ZkpRequestFacts {
	/** The held attestation: the `IssuerSigned` CBOR, base64url, as issued. */
	credential: string;
	/** The seed that opens the attestation's commitment (16 bytes). */
	seed: Uint8Array;
}

/** Signs the presenter's `dataToSign` with the credential's device key. */
export type DeviceSigner = (dataToSign: Uint8Array) => Promise<Uint8Array>;

/** One answered query, ready for the `vp_token`. */
export interface ZkpPresentationResult {
	/** The presentation bytes `assemble` produced. */
	presentation: Uint8Array;
	/** The pseudonym the proof derived, when the query asked for one. */
	pseudonym?: Uint8Array;
}

/** Host-supplied bytes are checked against the Rust catalogue before signing. */
export interface Circuit {
	readonly system: string;
	readonly file: string;
	readonly size: number;
}

export type CircuitLoader = (circuit: Circuit) => Uint8Array | Promise<Uint8Array>;

/** Explicit legacy circuit URLs. V2 uses the presenter's own catalogue. */
export interface ZkpArtifactSource {
	/** The Longfellow circuits (`circuits.zst`). */
	longfellowUrl?: string;
	/** The Vega shapes (`shapes.zst`). */
	vegaUrl?: string;
}

/**
 * The heavy half: loading the artifacts and proving. One implementation runs
 * in a Web Worker, one in the page, and a third will hand the work to the
 * native wrapper. Everything here is slow or memory-hungry, which is the whole
 * reason the seam exists.
 */
export interface ZkpHost {
	/** A name for logs. */
	readonly name: string;
	/** Loads the artifacts; names the systems that can prove afterwards. */
	load(source: ZkpArtifactSource): Promise<string[]>;
	/** The systems loaded so far. */
	systems(): Promise<string[]>;
	/** Runs the presenter chain, asking `sign` for the device signature. */
	present(
		request: ZkpPresentationRequest,
		sign: DeviceSigner,
	): Promise<ZkpPresentationResult>;
	/**
	 * Calls one of the module's stateless exports — reviewing a request,
	 * checking a delivered seed, judging a credential, writing a `vp_token`.
	 * They go through the host so the module is instantiated once per wallet,
	 * not once per thread with a question.
	 */
	call<T>(fn: StatelessExport, args: unknown[]): Promise<T>;
	/** Releases whatever the host holds (a worker, a wasm instance). */
	dispose(): void;
}

/** The refusal the presenter throws, as it crosses to JavaScript. */
export interface ZkpRefusal {
	/** What the wallet sends the verifier (`zkp_req`, Section 5). */
	error_code: string;
	/** `host` for an input the presenter could not read, else the rule's class. */
	kind: string;
	/** The stable code of the failed check. */
	code: string;
}

/** Whether a refusal is the presenter's own shape rather than a stray error. */
export function isZkpRefusal(value: unknown): value is ZkpRefusal {
	return (
		typeof value === 'object' &&
		value !== null &&
		typeof (value as ZkpRefusal).error_code === 'string' &&
		typeof (value as ZkpRefusal).code === 'string'
	);
}
