/**
 * WASM Transport: OpenID4VCI issuance (authorization-code grant) and
 * OpenID4VP presentation on the in-browser engine (siros-wallet-core
 * engine-adapter-wasm).
 *
 * The engine runs in the page and speaks WMP to this transport through
 * engine.request(); it reaches out through callbacks:
 *   fetch          -> straight from the page to the issuer / verifier (wasmPorts.createDirectFetch):
 *                     nothing goes through the backend; a server without CORS fails
 *                     as UNREACHABLE_FROM_BROWSER, and needs the remote engine
 *   pdp.evaluate   -> the issuer / verifier trust evaluators, fail closed (createTrustPdp)
 *   kv             -> sessionStorage, the authorization stash (createStorageKv)
 *   host.signingKey-> a fresh WSCD key; its public JWK (with kid) goes in the proof
 *   host.sign      -> the WSCD signs the proof the engine built (raw ES256)
 *   host.dpopProof / host.attestation -> the app's sign handler (sign_client_auth),
 *                     when one is registered; otherwise the engine's own DPoP key
 *   host.openAuthorization -> resolves the app's call with the authorization URL;
 *                     the app navigates (OpenIDFlowCallback). In a presentation,
 *                     the verifier's redirect after the response.
 *   host.match     -> the app's credential selection (see below)
 *   host.consent   -> yes, for exactly what the user selected
 *   host.vp        -> the app's sign handler (sign_presentation), built from the
 *                     user's selection kept here, never from the engine's ask alone;
 *                     each credential carries the transaction data entries it binds
 *
 * How the app's calls map onto one engine flow:
 *   startOID4VCIFlow({credentialOfferUri|credentialOffer, redirectUri})
 *       -> wmp.flow.start oid4vci; resolves with authorizationUrl + codeVerifier +
 *          issuerState when the engine opens the authorization, or with the
 *          credentials if the flow completes without one.
 *   (redirect; the page reloads; a new transport and a new engine session)
 *   startOID4VCIFlow({authorizationCode, ...})
 *       -> wmp.flow.action authorization_complete on the SAME flow id, read back
 *          from sessionStorage; the engine restores its stash from the kv.
 *
 * Presentation, one engine flow:
 *   startOID4VPFlow({requestUriRef, clientId})
 *       -> wmp.flow.start oid4vp. The engine fetches and verifies the request,
 *          asks the PDP about the verifier, then asks host.match; the call
 *          resolves there with the DCQL query and the verifier, while the
 *          match ask stays open for the user's choice.
 *   startOID4VPFlow({selectedCredentials})
 *       -> answers the open match ask; the engine vets the selection against
 *          the query, asks consent and the VP token, submits the response, and
 *          the call resolves on completion (with the verifier's redirect).
 *   reportNoMatchingCredentials()
 *       -> answers the match ask with nothing: the engine tells the verifier
 *          access_denied, the same answer as a decline.
 *   A match ask nobody answers (the user left the screen) is answered with
 *   nothing after STEP_TIMEOUT_MS, so the verifier is not left waiting.
 *
 * Deferred issuance: the engine polls the issuer itself (the `deferred`
 * progress names its interval and attempt budget); the step's wait grows to
 * cover that polling, and the call resolves with the credential when it
 * arrives.
 *
 * Transaction data: the match resolves the app's call with the entries
 * decoded for the consent popup (transactionData); the vp ask hands each
 * credential the raw entries that name its query, and the signer binds
 * their hashes (OID4VP 1.0 §8.4). An entry bound to no presented
 * credential, or one the signer cannot honour, is refused to the verifier
 * as invalid_transaction_data.
 *
 * Digital Credentials API: startDCAPIPresentation({request, origin}) runs
 * the same flow on the DC API request (the signed request object or its
 * plain parameters) and the browser's origin; the selection and signing go
 * as above (the signer gets the origin instead of a response URI), and the
 * completion carries dcApiResponse, which the wallet returns through the DC
 * API channel as it is.
 */

import { OIDFlowWebSocketTransport, RELEASED_FLOW_ERROR } from './OIDFlowWebSocketTransport';
import type { SignHandlerRequest, SignRequestHandler, SignResponse } from './OIDFlowWebSocketTransport';
import type { OIDFlowProgressEvent, OIDFlowRequest, OIDFlowResponse } from '../types/OIDFlowTypes';
import type { OID4VPFlowParams, OID4VPFlowResult, OID4VPSelectedCredential, OID4VPVerifierInfo } from '../types/OID4VPTypes';
import type { CredentialNotificationEvent, OID4VCIFlowParams, OID4VCIFlowResult, OID4VCITxCode } from '../types/OID4VCITypes';
import type { DcqlQuery } from 'dcql';
import type { TrustEvaluators } from '../types';
import type { ClaimPath } from '@/lib/verifiable-credentials/types';
import type { IWscdManagerClient, WscdKeyAlgorithm } from '@/lib/wscd-manager';
import {
	createWasmEngine,
	isWmpEngineError,
	toPlain,
	wmpCall,
	type EngineAttestationParams,
	type EngineDpopProofParams,
	type EngineSignParams,
	type EngineSigningKeyParams,
	type EngineKeyValue,
	type EngineMatchParams,
	type EngineMatchResult,
	type EngineConsentParams,
	type EngineVerifierInfo,
	type EngineVpParams,
	type EngineVpResult,
	type WasmEngine,
	type WasmEngineConfig,
} from '../wasm/WasmEngine';
import { PENDING_AUTHORIZATION_KEY, UnreachableFromBrowserError, createDirectFetch, createStorageKv, createTrustPdp } from '../wasm/wasmPorts';
import { logger } from '@/logger';
import { publicProgressPayload } from '../utils/progressRedaction';
import { ReleasedFlows } from '../utils/releasedFlows';
import { ZKP_REQ_REFUSED, requestsZkpReq, zkpReqRefusal } from '../utils/zkp-req-policy';
import {
	ENGINE_AUTHORIZATION_ANNOUNCE_TIMEOUT_MS,
	ENGINE_NO_MATCH_TIMEOUT_MS,
	ENGINE_PENDING_FLOW_MAX_AGE_MS,
	ENGINE_STEP_TIMEOUT_MS,
	OPENID4VCI_DEFERRED_MAX_WAIT_MS,
} from '@/config';
import {
	describeTransactionData,
	transactionDataCredentialIds,
	transactionDataForQuery,
} from '../utils/transactionData';

/** How long one step (start to redirect, or resume to credential) may take. */
const STEP_TIMEOUT_MS = ENGINE_STEP_TIMEOUT_MS ?? 3 * 60_000;
/** A pending authorization older than this is not resumed. */
const PENDING_MAX_AGE_MS = ENGINE_PENDING_FLOW_MAX_AGE_MS ?? 60 * 60 * 1000;
/** The longest the wait for a deferred credential may grow to. */
const DEFERRED_MAX_WAIT_MS = OPENID4VCI_DEFERRED_MAX_WAIT_MS ?? 15 * 60_000;

// The flow id across the redirect (same tab, so sessionStorage). Defined with
// the storage ports, so logout can clear it without loading this module.
export { PENDING_AUTHORIZATION_KEY };

/**
 * The error code of a flow that failed because the browser could not reach an
 * issuer or verifier (most often: it sends no CORS headers). Local mode sends
 * nothing through the backend, so such servers need the remote engine.
 */
export const UNREACHABLE_FROM_BROWSER = 'UNREACHABLE_FROM_BROWSER';

/** The engine's authorization stash in its kv (engine-core oid4vci stash_key). */
const ENGINE_STASH_KEY = (flowId: string) => `oid4vci:auth-code:${flowId}`;
/** How long reportNoMatchingCredentials waits for the engine to end the flow (ENGINE_NO_MATCH_TIMEOUT_IN_SECONDS). */
const NO_MATCH_TIMEOUT_MS = ENGINE_NO_MATCH_TIMEOUT_MS ?? 10_000;
/**
 * How long openAuthorization waits for the authorization_required notification
 * (the engine delivers notifications asynchronously, so it may arrive after the call;
 * ENGINE_AUTHORIZATION_ANNOUNCE_TIMEOUT_IN_SECONDS).
 */
const AUTHORIZATION_ANNOUNCE_TIMEOUT_MS = ENGINE_AUTHORIZATION_ANNOUNCE_TIMEOUT_MS ?? 2_000;

export interface OIDFlowWasmTransportOptions {
	backendUrl: string;
	tenantId: string;
	/** A valid backend access token (refreshed when expired). */
	getAuthToken: () => Promise<string>;
	trustEvaluators: TrustEvaluators;
	/** The WSCD manager client; its keys sign the proofs. */
	getWscd: () => IWscdManagerClient | null;
	/** Defaults to window.sessionStorage. */
	storage?: Storage;
	/** The largest credential batch to ask for (default 1). */
	maxBatchSize?: number;
	/**
	 * The client_id the issuer's authorization server registered for this wallet
	 * (the backend's issuer record), or undefined for an unregistered client.
	 */
	getRegisteredClientId?: (credentialIssuer: string) => Promise<string | undefined>;
	/**
	 * Builds the engine instead of loading the .wasm: the engine server
	 * (createRemoteEngineFactory, for core_remote), or a fake in tests.
	 */
	engineFactory?: (config: WasmEngineConfig) => Promise<WasmEngine>;
	/**
	 * The engine runs on the backend (core_remote): it fetches the offer and the
	 * issuer metadata itself, so the page does not (an issuer without CORS
	 * headers is then no obstacle).
	 */
	remoteEngine?: boolean;
}

interface PendingAuthorization {
	flowId: string;
	state: string;
	credentialIssuer?: string;
	configurationId?: string;
	/** The configuration's credential format, from the issuer metadata. */
	format?: string;
	savedAt: number;
}

interface VciFlow {
	flowId: string;
	credentialIssuer?: string;
	configurationIds: string[];
	/** From the authorization_required progress step. */
	authorization?: { url: string; state: string; codeVerifier: string };
	/** Set while openAuthorization waits for that step. */
	onAuthorization?: () => void;
	/** The kid of the key the last signingKey answer named. */
	lastKid?: string;
	/**
	 * The kids of every key this flow issued through signingKey. A signature is
	 * only ever produced for a key in this set, so a buggy or compromised engine
	 * cannot get a key-proof signature from a credential key some other flow
	 * (or an already-issued credential) owns.
	 */
	issuedKids?: Set<string>;
	/** The credential format (the engine's completion does not carry it). */
	format?: string;
	transactionId?: string;
	/** The offer's pre-authorized code and its tx_code description. */
	preAuthorizedCode?: string;
	txCodeConfig?: OID4VCITxCode;
	/** The engine's open tx_code ask; null declines it. */
	txCodeAnswer?: (code: string | null) => void;
	txCodeTimer?: ReturnType<typeof setTimeout>;
	waiter: {
		resolve: (r: OID4VCIFlowResult) => void;
		timer: ReturnType<typeof setTimeout>;
	} | null;
	/** A host the browser could not reach during this flow (CORS, most often). */
	unreachableHost?: string;
	ended: boolean;
}

type IssuedCredential = NonNullable<OID4VCIFlowResult['credentials']>[number];

/** What the user selected for one credential query; the vp ask is checked against it. */
interface VpChoice {
	credentialId: string;
	credentialQueryId: string;
	credentialRaw: string;
	disclosedClaims: ClaimPath[];
}

interface VpFlow {
	flowId: string;
	/** The app's pending call (the match step, then the completion). */
	waiter: {
		resolve: (r: OID4VPFlowResult) => void;
		timer: ReturnType<typeof setTimeout>;
	} | null;
	/** The engine's open match ask. */
	matchAnswer?: (answer: EngineMatchResult) => void;
	matchTimer?: ReturnType<typeof setTimeout>;
	/** Set with the answer; the vp ask must carry it back. */
	selectionHandle?: string;
	/** query id -> the user's choice. */
	choices: Map<string, VpChoice>;
	/** The verifier's redirect after the response (via openAuthorization). */
	redirectUri?: string;
	/** The match was answered with nothing because nothing matched. */
	noMatch?: boolean;
	/** The request's raw transaction data entries (base64url JSON). */
	transactionData: string[];
	/** A host the browser could not reach during this flow (CORS, most often). */
	unreachableHost?: string;
	/**
	 * For a Digital Credentials API presentation, the caller origin the browser
	 * verified when it opened the channel. The handover and KB-JWT bind this,
	 * never the origin the engine's ask names, so a buggy or compromised engine
	 * cannot rebind the presentation to another origin or redirect it.
	 */
	dcApiOrigin?: string;
	ended: boolean;
}

export class OIDFlowWasmTransport extends OIDFlowWebSocketTransport {
	private readonly wasmOpts: OIDFlowWasmTransportOptions;
	private readonly wasmStorage: Storage;
	private enginePromise: Promise<WasmEngine> | null = null;
	private engineFetchFn: WasmEngineConfig['fetch'] | null = null;
	private kvStore: EngineKeyValue | null = null;
	private sessionPromise: Promise<string> | null = null;
	private wasmConnected = false;

	private readonly wasmSignHandlers = new Set<SignRequestHandler>();
	private readonly wasmProgressCallbacks = new Set<(event: OIDFlowProgressEvent) => void>();
	private readonly wasmErrorCallbacks = new Set<(error: Error) => void>();

	private readonly vciFlows = new Map<string, VciFlow>();
	private readonly vpFlows = new Map<string, VpFlow>();
	/** The presentation the next selection (or no-match report) answers. */
	private currentVpFlowId: string | null = null;
	/** The flow started last, of either kind: what releaseFlow() ends. */
	private lastStartedFlowId: string | null = null;
	private readonly releasedFlows = new ReleasedFlows();
	constructor(opts: OIDFlowWasmTransportOptions) {
		// The base class is only used for its handler registry and type: no
		// WebSocket is ever opened.
		super('', '', opts.tenantId, opts.trustEvaluators);
		this.wasmOpts = opts;
		this.wasmStorage = opts.storage ?? window.sessionStorage;
	}

	// ===== Registration =====
	// No WebSocket is opened in this mode, so handlers live only here.

	override onSignRequest(handler: SignRequestHandler): () => void {
		this.wasmSignHandlers.add(handler);
		return () => { this.wasmSignHandlers.delete(handler); };
	}

	override onProgress(callback: (event: OIDFlowProgressEvent) => void): () => void {
		this.wasmProgressCallbacks.add(callback);
		return () => { this.wasmProgressCallbacks.delete(callback); };
	}

	override onError(callback: (error: Error) => void): () => void {
		this.wasmErrorCallbacks.add(callback);
		return () => { this.wasmErrorCallbacks.delete(callback); };
	}

	// ===== Connection lifecycle =====

	override async connect(): Promise<void> {
		await this.ensureSession();
		this.wasmConnected = true;
	}

	override isConnected(): boolean {
		return this.wasmConnected;
	}

	override async disconnect(): Promise<void> {
		this.wasmConnected = false;
		this.failAllFlows('TRANSPORT_CLOSED', 'Transport disconnected');
		this.failAllVpFlows('TRANSPORT_CLOSED', 'Transport disconnected');
		const session = this.sessionPromise;
		const engine = this.enginePromise;
		this.sessionPromise = null;
		if (session && engine) {
			try {
				const [e, sessionId] = await Promise.all([engine, session]);
				await e.request('wmp.session.close', { wmp: { session_id: sessionId, version: '0.1' } });
			} catch {
				// the session dies with the page anyway
			}
		}
	}

	/**
	 * The wallet cancelled the flow in progress (the page unmounted, or the
	 * call failed): end it here and in the engine, answer the app's pending
	 * call, and refuse any callback for it that arrives late.
	 */
	override releaseFlow(): void {
		const flowId = this.lastStartedFlowId;
		if (!flowId) return;
		this.lastStartedFlowId = null;
		this.releasedFlows.add(flowId);

		const vci = this.vciFlows.get(flowId);
		const vp = this.vpFlows.get(flowId);
		if (vci && !vci.ended) {
			this.endFlow(vci);
			this.settle(vci, errorResult('RELEASED', RELEASED_FLOW_ERROR));
		} else if (vp && !vp.ended) {
			this.endVpFlow(vp);
			this.settleVp(vp, vpError('RELEASED', RELEASED_FLOW_ERROR));
		} else {
			return;
		}
		this.cancelEngineFlow(flowId);
	}

	/** Best effort: the engine drops the flow's state now instead of at its own timeout. */
	private cancelEngineFlow(flowId: string): void {
		const engine = this.enginePromise;
		const session = this.sessionPromise;
		if (!engine || !session) return;
		Promise.all([engine, session])
			.then(([e, sessionId]) => wmpCall(e, 'wmp.flow.cancel', { wmp: meta(sessionId), flow_id: flowId, reason: 'released' }))
			.catch(() => {
				// the flow ends with the session anyway
			});
	}

	override resetReconnectAttempts(): void {
		// nothing to reconnect: the engine runs in the page
	}

	// ===== OID4VCI =====

	override async startOID4VCIFlow(params: OID4VCIFlowParams): Promise<OID4VCIFlowResult> {
		if (params.authorizationCode) {
			return this.resumeAuthorization(params.authorizationCode);
		}
		if (params.credentialOfferUri || params.credentialOffer) {
			return this.startIssuance(params);
		}
		if (params.preAuthorizedCode) {
			return this.answerTxCode(params.preAuthorizedCode, params.txCodeInput);
		}
		return errorResult('INVALID_PARAMS', 'No credential offer or authorization code to continue with');
	}

	override sendCredentialNotification(flowId: string, notificationId: string, event: CredentialNotificationEvent): void {
		(async () => {
			const engine = await this.engine();
			const sessionId = await this.ensureSession();
			await wmpCall(engine, 'wmp.flow.start', {
				wmp: meta(sessionId),
				flow_id: `cn-${crypto.randomUUID()}`,
				flow_type: 'credential_notification',
				params: { issuance_flow_id: flowId, notification_id: notificationId, event },
			});
		})().catch((err) => logger.debug('[wasm] credential notification not forwarded', reason(err)));
	}

	// ===== OID4VP =====

	override async startOID4VPFlow(params: OID4VPFlowParams): Promise<OID4VPFlowResult> {
		if (params.selectedCredentials) {
			return this.answerSelection(params.selectedCredentials);
		}
		if (params.requestUriRef) {
			return this.startPresentation(params.requestUriRef, params.clientId ?? undefined);
		}
		return vpError('INVALID_PARAMS', 'No authorization request or credential selection to continue with');
	}

	/**
	 * The app's matching found nothing: answer the match with nothing, so the
	 * engine tells the verifier access_denied. Null when no match is open.
	 */
	override async reportNoMatchingCredentials(): Promise<OID4VPFlowResult | null> {
		const flow = this.currentVpFlow();
		if (!flow?.matchAnswer) return null;
		flow.noMatch = true;
		const done = this.waitForVp(flow, NO_MATCH_TIMEOUT_MS);
		this.answerMatch(flow, { selections: [] });
		const r = await done;
		return {
			success: false,
			error: {
				code: 'NO_MATCHING_CREDENTIALS',
				message: r.error?.message ?? 'No matching credentials',
				...(r.error?.details ? { details: r.error.details } : {}),
			},
		};
	}

	override async request<T>(flowRequest: OIDFlowRequest): Promise<OIDFlowResponse<T>> {
		throw new Error(`Generic requests are not supported by the in-browser engine (${flowRequest.type})`);
	}

	// ===== The flow =====

	private async startIssuance(params: OID4VCIFlowParams): Promise<OID4VCIFlowResult> {
		if (!params.redirectUri) {
			return errorResult('INVALID_PARAMS', 'A redirect URI is required for the authorization-code flow');
		}
		// The offer is read here first: the client_id the authorization server
		// knows depends on the issuer, and the engine needs it at the start. A
		// remote engine fetches an offer by reference itself (the page may not
		// reach the issuer); its issuer then arrives with offer_parsed, too late
		// for the client_id.
		const offerByReference = this.wasmOpts.remoteEngine && !params.credentialOffer && !!params.credentialOfferUri;
		let offer: Record<string, unknown> = {};
		if (!offerByReference) {
			try {
				offer = await this.readOffer(params);
			} catch (err) {
				if (err instanceof UnreachableFromBrowserError) return errorResult(UNREACHABLE_FROM_BROWSER, err.message);
				return errorResult('OFFER_UNAVAILABLE', reason(err));
			}
		}
		const clientId = await this.registeredClientId(offer.credential_issuer);
		const configurationIds = Array.isArray(offer.credential_configuration_ids)
			? offer.credential_configuration_ids.filter((id): id is string => typeof id === 'string')
			: [];
		// The format is read from the page only; a remote engine's completion
		// leaves the app to infer it from the credential.
		let format: string | undefined;
		if (!this.wasmOpts.remoteEngine) {
			try {
				format = await this.configurationFormat(offer.credential_issuer as string, configurationIds[0]);
			} catch (err) {
				return errorResult(UNREACHABLE_FROM_BROWSER, reason(err));
			}
		}

		let engine: WasmEngine;
		let sessionId: string;
		try {
			engine = await this.engine();
			sessionId = await this.ensureSession();
		} catch (err) {
			return errorResult('ENGINE_UNAVAILABLE', reason(err));
		}

		const flow = this.newFlow(`vci-${crypto.randomUUID()}`);
		flow.credentialIssuer = typeof offer.credential_issuer === 'string' ? offer.credential_issuer : undefined;
		flow.configurationIds = configurationIds;
		flow.format = format;
		const preAuthorized = preAuthorizedGrant(offer);
		if (preAuthorized) {
			flow.preAuthorizedCode = preAuthorized.code;
			flow.txCodeConfig = preAuthorized.txCode;
		}
		const result = this.waitForStep(flow);

		// Resolves when the flow completes, or once the authorization is opened
		// (the flow then stays open for the resume). The step result comes from
		// the notifications and host callbacks, settled below. The offer goes in
		// by value (it was fetched above); without a registered client_id the
		// engine uses the redirect_uri (the unregistered-client convention).
		wmpCall(engine, 'wmp.flow.start', {
			wmp: meta(sessionId),
			flow_id: flow.flowId,
			flow_type: 'oid4vci',
			params: {
				...(offerByReference
					? { credential_offer_uri: params.credentialOfferUri }
					: { credential_offer: `openid-credential-offer://?credential_offer=${encodeURIComponent(JSON.stringify(offer))}` }),
				redirect_uri: params.redirectUri,
				...(clientId ? { client_id: clientId } : {}),
				// The wallet's key algorithms, most preferred first, so the engine
				// negotiates the proof algorithm against the issuer up front instead
				// of only discovering an ES384-only issuer at the sign step. An engine
				// that does not read it (pre-0.19) ignores it; the default it would
				// otherwise assume is this same list.
				key_algorithms: [...SUPPORTED_KEY_ALGORITHMS],
			},
		}).catch((err) => this.failFlow(flow, err));

		return result;
	}

	private async resumeAuthorization(code: string): Promise<OID4VCIFlowResult> {
		const pending = this.takePending();
		if (!pending) {
			return errorResult('NO_PENDING_AUTHORIZATION', 'No authorization in progress to resume');
		}
		let engine: WasmEngine;
		let sessionId: string;
		try {
			engine = await this.engine();
			sessionId = await this.ensureSession();
		} catch (err) {
			return errorResult('ENGINE_UNAVAILABLE', reason(err));
		}

		const flow = this.newFlow(pending.flowId);
		flow.credentialIssuer = pending.credentialIssuer;
		if (pending.configurationId) flow.configurationIds = [pending.configurationId];
		flow.format = pending.format;
		const result = this.waitForStep(flow);

		// The engine checks the state against its stash (CSRF); the app has
		// already compared the redirect's state with the one saved before it.
		wmpCall(engine, 'wmp.flow.action', {
			wmp: meta(sessionId),
			flow_id: flow.flowId,
			action: 'authorization_complete',
			params: { code, state: pending.state },
		}).catch((err) => this.failFlow(flow, err));

		return result;
	}

	private newFlow(flowId: string): VciFlow {
		const flow: VciFlow = { flowId, configurationIds: [], waiter: null, ended: false };
		this.vciFlows.set(flowId, flow);
		this.lastStartedFlowId = flowId;
		this.releasedFlows.delete(flowId);
		return flow;
	}

	private waitForStep(flow: VciFlow, timeoutMs = STEP_TIMEOUT_MS): Promise<OID4VCIFlowResult> {
		return new Promise((resolve) => {
			flow.waiter = { resolve, timer: this.stepTimer(flow, resolve, timeoutMs) };
		});
	}

	private stepTimer(flow: VciFlow, resolve: (r: OID4VCIFlowResult) => void, timeoutMs: number): ReturnType<typeof setTimeout> {
		return setTimeout(() => {
			flow.waiter = null;
			// The app reports the failure: end the flow here and in the engine,
			// and refuse any signature the engine still asks for it.
			this.endFlow(flow);
			this.releasedFlows.add(flow.flowId);
			this.cancelEngineFlow(flow.flowId);
			resolve(errorResult('TIMEOUT', 'The issuance took too long'));
		}, timeoutMs);
	}

	/** Restarts the pending call's timeout (the engine is polling a deferred credential). */
	private extendStep(flow: VciFlow, timeoutMs: number): void {
		if (!flow.waiter) return;
		clearTimeout(flow.waiter.timer);
		flow.waiter.timer = this.stepTimer(flow, flow.waiter.resolve, timeoutMs);
	}

	private settle(flow: VciFlow, result: OID4VCIFlowResult): void {
		const waiter = flow.waiter;
		flow.waiter = null;
		if (!waiter) return;
		clearTimeout(waiter.timer);
		waiter.resolve(result);
	}

	private endFlow(flow: VciFlow): void {
		flow.ended = true;
		this.respondTxCode(flow, null);
		this.vciFlows.delete(flow.flowId);
	}

	/**
	 * The user's transaction code answers the engine's open tx_code ask; the
	 * call resolves when the flow completes. No code (the prompt was
	 * cancelled) declines the ask.
	 */
	private async answerTxCode(preAuthorizedCode: string, txCode: string | undefined): Promise<OID4VCIFlowResult> {
		const flow = Array.from(this.vciFlows.values())
			.find((f) => !f.ended && f.txCodeAnswer && f.preAuthorizedCode === preAuthorizedCode);
		if (!flow) {
			return errorResult('NO_TX_CODE_REQUEST', 'No issuance is waiting for a transaction code');
		}
		if (!txCode) {
			this.endFlow(flow);
			return errorResult('TX_CODE_DECLINED', 'No transaction code was given');
		}
		const result = this.waitForStep(flow);
		this.respondTxCode(flow, txCode);
		return result;
	}

	/** Answers the engine's tx_code ask once; false when none is open. */
	private respondTxCode(flow: VciFlow, code: string | null): boolean {
		const respond = flow.txCodeAnswer;
		if (!respond) return false;
		flow.txCodeAnswer = undefined;
		clearTimeout(flow.txCodeTimer);
		flow.txCodeTimer = undefined;
		respond(code);
		return true;
	}

	private failFlow(flow: VciFlow, err: unknown): void {
		if (flow.ended) return;
		this.endFlow(flow);
		if (flow.unreachableHost) {
			this.settle(flow, errorResult(UNREACHABLE_FROM_BROWSER, new UnreachableFromBrowserError(flow.unreachableHost).message));
			return;
		}
		const code = isWmpEngineError(err) && typeof err.data?.reason === 'string'
			? err.data.reason
			: 'FLOW_ERROR';
		this.settle(flow, errorResult(code.toUpperCase(), reason(err)));
	}

	private failAllFlows(code: string, message: string): void {
		Array.from(this.vciFlows.values()).forEach((flow) => {
			this.endFlow(flow);
			this.settle(flow, errorResult(code, message));
		});
	}

	/**
	 * The remote engine's event stream dropped mid-flow. The asks and the
	 * completion ride that stream, so every open flow is now stuck: fail them at
	 * once (as the WMP transport does) rather than let them wait out the step
	 * timeout. The transport stays usable; a later flow re-opens the session.
	 */
	private handleEngineStreamLost(err: Error): void {
		const message = err.message || 'the connection to the remote engine was lost';
		this.failAllFlows('ENGINE_UNAVAILABLE', message);
		this.failAllVpFlows('ENGINE_UNAVAILABLE', message);
	}

	private baseResult(flow: VciFlow): OID4VCIFlowResult {
		const r: OID4VCIFlowResult = { success: true, flowId: flow.flowId };
		if (flow.credentialIssuer) r.credentialIssuerIdentifier = flow.credentialIssuer;
		if (flow.configurationIds[0]) r.selectedCredentialConfigurationId = flow.configurationIds[0];
		return r;
	}

	/** The single flow a callback without a usable flow id belongs to. */
	private flowFor(flowId: string | undefined): VciFlow | undefined {
		if (flowId && this.vciFlows.has(flowId)) return this.vciFlows.get(flowId);
		const live = Array.from(this.vciFlows.values()).filter((f) => !f.ended);
		return live.length === 1 ? live[0] : undefined;
	}
	// ===== The presentation flow =====
	/**
	 * A Digital Credentials API request: the request (DCAPIRequest.engineParams)
	 * and the origin the DC API channel verified. Resolves like startOID4VPFlow;
	 * after the selection, the result carries dcApiResponse.
	 */
	async startDCAPIPresentation(params: { request: Record<string, unknown>; origin: string }): Promise<OID4VPFlowResult> {
		if (!params.origin) return vpError('INVALID_PARAMS', 'A DC API presentation needs the caller\'s origin');
		return this.runPresentation({ ...params.request, origin: params.origin });
	}

	private startPresentation(requestUri: string, clientId: string | undefined): Promise<OID4VPFlowResult> {
		// The URL form, so the engine compares the outer client_id with the
		// request object's (RFC 9101 §5.2).
		const query = new URLSearchParams();
		if (clientId) query.set('client_id', clientId);
		query.set('request_uri', requestUri);
		return this.runPresentation(`openid4vp://?${query.toString()}`);
	}
	/** Starts an oid4vp engine flow on the given request (a URL, or the DC API params). */
	private async runPresentation(request: string | Record<string, unknown>): Promise<OID4VPFlowResult> {
		let engine: WasmEngine;
		let sessionId: string;
		try {
			engine = await this.engine();
			sessionId = await this.ensureSession();
		} catch (err) {
			return vpError('ENGINE_UNAVAILABLE', reason(err));
		}

		// A presentation left open (the user went back) is declined first.
		const previous = this.currentVpFlow();
		if (previous) this.answerMatch(previous, { selections: [] });

		const flow: VpFlow = { flowId: `vp-${crypto.randomUUID()}`, waiter: null, choices: new Map(), transactionData: [], ended: false };
		this.vpFlows.set(flow.flowId, flow);
		if (typeof request === 'object' && typeof request.origin === 'string' && request.origin) {
			// A DC API presentation carries the caller origin the browser verified;
			// keep it on the flow so the sign step binds it, not the engine's.
			flow.dcApiOrigin = request.origin;
		}
		this.currentVpFlowId = flow.flowId;
		// The flow releaseFlow() ends when the user cancels (presentations too).
		this.lastStartedFlowId = flow.flowId;
		const result = this.waitForVp(flow);

		// The call resolves only when the flow ends; the steps come from the
		// host callbacks and the notifications.
		wmpCall(engine, 'wmp.flow.start', {
			wmp: meta(sessionId),
			flow_id: flow.flowId,
			flow_type: 'oid4vp',
			params: request,
		}).catch((err) => this.failVpFlow(flow, err));

		return result;
	}

	/** The user's selection answers the engine's open match ask. */
	private async answerSelection(selected: OID4VPSelectedCredential[]): Promise<OID4VPFlowResult> {
		const flow = this.currentVpFlow();
		if (!flow?.matchAnswer) {
			return vpError('NO_PRESENTATION_IN_PROGRESS', 'No presentation is waiting for a credential selection');
		}
		const choices = new Map<string, VpChoice>();
		for (const c of selected) {
			if (choices.has(c.credentialQueryId)) {
				return vpError('INVALID_SELECTION', `More than one credential selected for query ${c.credentialQueryId}`);
			}
			choices.set(c.credentialQueryId, {
				credentialId: c.walletCredentialRef,
				credentialQueryId: c.credentialQueryId,
				credentialRaw: c.credentialRaw,
				disclosedClaims: c.disclosedClaims ?? [],
			});
		}
		flow.choices = choices;
		flow.selectionHandle = choices.size ? newSelectionHandle() : undefined;

		const result = this.waitForVp(flow);
		this.answerMatch(flow, {
			selections: Array.from(choices.values()).map((c) => ({
				credential_query_id: c.credentialQueryId,
				credential_id: c.credentialId,
				// The engine takes claim paths as dotted strings, as go-wallet-backend does.
				disclosed_claims: c.disclosedClaims.map((path) => path.join('.')),
			})),
			...(flow.selectionHandle ? { handle: flow.selectionHandle } : {}),
		});
		return result;
	}

	private currentVpFlow(): VpFlow | undefined {
		const flow = this.currentVpFlowId ? this.vpFlows.get(this.currentVpFlowId) : undefined;
		return flow && !flow.ended ? flow : undefined;
	}

	private waitForVp(flow: VpFlow, timeoutMs = STEP_TIMEOUT_MS): Promise<OID4VPFlowResult> {
		if (flow.waiter) {
			clearTimeout(flow.waiter.timer);
			flow.waiter.resolve(vpError('SUPERSEDED', 'Superseded by a newer request'));
		}
		return new Promise((resolve) => {
			const timer = setTimeout(() => {
				flow.waiter = null;
				// The app reports the failure: end the flow (its selection with it)
				// here and in the engine, so nothing is signed or presented later.
				this.endVpFlow(flow);
				this.releasedFlows.add(flow.flowId);
				this.cancelEngineFlow(flow.flowId);
				resolve(vpError('TIMEOUT', 'The presentation took too long'));
			}, timeoutMs);
			flow.waiter = { resolve, timer };
		});
	}

	private settleVp(flow: VpFlow, result: OID4VPFlowResult): void {
		const waiter = flow.waiter;
		flow.waiter = null;
		if (!waiter) return;
		clearTimeout(waiter.timer);
		waiter.resolve(result);
	}

	/** Answers the engine's match ask once; false when none is open. */
	private answerMatch(flow: VpFlow, answer: EngineMatchResult): boolean {
		const respond = flow.matchAnswer;
		if (!respond) return false;
		flow.matchAnswer = undefined;
		clearTimeout(flow.matchTimer);
		flow.matchTimer = undefined;
		respond(answer);
		return true;
	}

	private endVpFlow(flow: VpFlow): void {
		flow.ended = true;
		// An open match ask is answered with nothing, so the engine ends too.
		this.answerMatch(flow, { selections: [] });
		flow.choices.clear(); // the raw credentials are not kept past the flow
		flow.selectionHandle = undefined;
		this.vpFlows.delete(flow.flowId);
		if (this.currentVpFlowId === flow.flowId) this.currentVpFlowId = null;
	}

	private failVpFlow(flow: VpFlow, err: unknown): void {
		if (flow.ended) return;
		this.endVpFlow(flow);
		if (flow.unreachableHost) {
			this.settleVp(flow, vpError(UNREACHABLE_FROM_BROWSER, new UnreachableFromBrowserError(flow.unreachableHost).message));
			return;
		}
		const data = isWmpEngineError(err) ? err.data : undefined;
		const code = typeof data?.reason === 'string' ? data.reason : 'FLOW_ERROR';
		this.settleVp(flow, vpError(code.toUpperCase(), reason(err), data as Record<string, unknown> | undefined));
	}

	private failAllVpFlows(code: string, message: string): void {
		Array.from(this.vpFlows.values()).forEach((flow) => {
			this.endVpFlow(flow);
			this.settleVp(flow, vpError(code, message));
		});
	}

	private handleVpNotification(flow: VpFlow, method: string, params: Record<string, unknown>): void {
		switch (method) {
			case 'wmp.flow.progress':
				this.emitWasmProgress({
					flowId: flow.flowId,
					stage: String(params.step ?? ''),
					payload: publicProgressPayload((params.payload ?? {}) as Record<string, unknown>),
				});
				break;
			case 'wmp.flow.complete': {
				const r = (params.result ?? {}) as Record<string, unknown>;
				const redirect = typeof r.redirect_uri === 'string' && r.redirect_uri ? { redirect_uri: r.redirect_uri } : undefined;
				const dcApiResponse = dcApiPayload(r.dc_api_response);
				let result: OID4VPFlowResult;
				if (r.presented === true) {
					result = {
						success: true,
						...(flow.redirectUri ? { redirectUri: flow.redirectUri } : {}),
						...(dcApiResponse ? { dcApiResponse } : {}),
					};
				} else if (flow.noMatch || r.matched === false) {
					result = vpError('NO_MATCHING_CREDENTIALS', 'No matching credentials', redirect);
				} else if (r.declined === true) {
					result = vpError('PRESENTATION_DECLINED', 'The presentation was declined', redirect);
				} else if (r.refused === true) {
					// The engine's consent policy refused the selection (the reason class only).
					result = vpError('PRESENTATION_REFUSED', typeof r.reason === 'string' ? r.reason : 'The presentation was refused');
				} else {
					result = vpError('PRESENTATION_FAILED', 'The presentation ended without a response');
				}
				// A refusal on the DC API channel is an error response the wallet returns too.
				if (!result.success && dcApiResponse) result.dcApiResponse = dcApiResponse;
				this.endVpFlow(flow);
				this.settleVp(flow, result);
				break;
			}
			case 'wmp.flow.error': {
				const data = (params.data ?? undefined) as Record<string, unknown> | undefined;
				this.endVpFlow(flow);
				if (flow.unreachableHost) {
					this.settleVp(flow, vpError(UNREACHABLE_FROM_BROWSER, new UnreachableFromBrowserError(flow.unreachableHost).message));
					break;
				}
				this.settleVp(flow, vpError(
					typeof data?.reason === 'string' ? data.reason.toUpperCase() : `WMP_${params.code}`,
					typeof params.message === 'string' ? params.message : 'Presentation failed',
					data,
				));
				break;
			}
		}
	}

	/**
	 * The engine asks which credentials to present. The app's call resolves
	 * here with the query and the verifier; the ask stays open until the
	 * user's selection (or a no-match report, or the step timeout).
	 */
	private hostMatch(p: EngineMatchParams): Promise<EngineMatchResult> {
		const flow = this.vpFlows.get(p.flow_id);
		if (!flow || flow.ended) return Promise.resolve({ selections: [] });

		let transactionData: ReturnType<typeof describeTransactionData> = [];
		if (p.transaction_data?.length) {
			try {
				transactionData = describeTransactionData(p.transaction_data);
			} catch (err) {
				this.endVpFlow(flow);
				this.settleVp(flow, vpError('TRANSACTION_DATA_INVALID', reason(err)));
				return Promise.resolve({ selections: [] });
			}
			flow.transactionData = [...p.transaction_data];
		}
		if (!p.dcql_query) {
			this.endVpFlow(flow);
			this.settleVp(flow, vpError('NO_DCQL_QUERY', 'The verifier sent no DCQL query'));
			return Promise.resolve({ selections: [] });
		}
		if (requestsZkpReq(p.dcql_query)) {
			// The zkp_req policy wants a verified signed request and an encrypted
			// response, but in this transport the engine - not the page - verifies
			// the request and encrypts the response, so the wallet cannot confirm
			// either here yet. Fail closed, as the WebSocket transport's policy does
			// for an unsigned request; wire the real check once the engine surfaces
			// the verified request and the response encryption. (ZK is not live.)
			this.endVpFlow(flow);
			this.settleVp(flow, vpError(ZKP_REQ_REFUSED,
				zkpReqRefusal(undefined, 'not-yet-known') ?? 'zkp_req presentations are not supported by this transport yet'));
			return Promise.resolve({ selections: [] });
		}

		return new Promise<EngineMatchResult>((resolve) => {
			flow.matchAnswer = resolve;
			flow.matchTimer = setTimeout(() => {
				logger.warn('[wasm] no credential selection in time; declining the presentation');
				this.answerMatch(flow, { selections: [] });
			}, STEP_TIMEOUT_MS);
			this.settleVp(flow, {
				success: true,
				dcqlQuery: p.dcql_query as unknown as DcqlQuery.Input,
				verifierInfo: toVerifierInfo(p.verifier, p.dcql_query),
				...(transactionData.length ? { transactionData } : {}),
			});
		});
	}

	/** The selection screen was the consent: yes, for exactly what was selected. */
	private async hostConsent(p: EngineConsentParams): Promise<{ consented: boolean }> {
		const flow = this.vpFlows.get(p.flow_id);
		if (!flow || flow.ended || !flow.choices.size) return { consented: false };
		const selected = new Set(Array.from(flow.choices.values()).flatMap((c) => c.disclosedClaims.map((path) => path.join('.'))));
		return { consented: (p.requested_claims ?? []).every((claim) => selected.has(claim)) };
	}

	/**
	 * The VP token, from the user's selection: the engine's ask names which
	 * query answers to include and must carry the selection's handle; the
	 * credential and the disclosed claims come from what the user chose.
	 */
	private async hostVp(p: EngineVpParams): Promise<EngineVpResult> {
		const flow = this.vpFlows.get(p.flow_id);
		if (!flow || flow.ended || !flow.selectionHandle) throw new Error('no consent for this presentation');
		if (p.selection_handle !== flow.selectionHandle) throw new Error('the selection handle is missing or unknown');
		if (!p.selections?.length) throw new Error('no credential to present');
		// The entries the user approved are the request's; the ask must not add any.
		const asked = p.transaction_data ?? [];
		if (asked.length !== flow.transactionData.length || asked.some((raw, i) => raw !== flow.transactionData[i])) {
			throw new Error('the transaction data differs from the request');
		}
		const presentedQueries = new Set(p.selections.map((s) => s.credential_query_id));
		if (flow.transactionData.some((raw) => !transactionDataCredentialIds(raw).some((id) => presentedQueries.has(id)))) {
			// An entry no presented credential can carry cannot be honoured.
			return { vp_token: '', refusal: { code: 'UNSUPPORTED_TRANSACTION_DATA' } };
		}

		const seen = new Set<string>();
		const credentialsToInclude = p.selections.map((s) => {
			const choice = flow.choices.get(s.credential_query_id);
			if (!choice || choice.credentialId !== s.credential_id || seen.has(s.credential_query_id)) {
				throw new Error(`credential query ${s.credential_query_id} was not selected`);
			}
			seen.add(s.credential_query_id);
			const transactionData = transactionDataForQuery(flow.transactionData, choice.credentialQueryId);
			return {
				credentialId: choice.credentialId,
				credentialQueryId: choice.credentialQueryId,
				disclosedClaims: choice.disclosedClaims,
				credentialRaw: choice.credentialRaw,
				...(transactionData.length ? { transactionData } : {}),
			};
		});

		// The DC API channel: the mdoc handover and the KB-JWT bind the origin.
		// For a DC API flow that origin is the one the browser verified, never the
		// one the engine's ask names - a remote engine must not rebind it, nor turn
		// a same-device DC API presentation into a redirect to a response_uri it
		// chose. Other flows keep binding the engine's response_uri/origin.
		let responseUri = p.response_uri || undefined;
		let signingOrigin = responseUri ? undefined : p.origin || undefined;
		if (flow.dcApiOrigin) {
			if (responseUri) throw new Error('a DC API presentation cannot be redirected to a response_uri');
			if (p.origin && p.origin !== flow.dcApiOrigin) {
				throw new Error('the engine named an origin the browser did not verify');
			}
			responseUri = undefined;
			signingOrigin = flow.dcApiOrigin;
		}

		let response: SignResponse;
		try {
			response = await this.callSignHandler({
				flowId: flow.flowId,
				messageId: `vp-${crypto.randomUUID()}`,
				action: 'sign_presentation',
				params: {
					audience: p.audience,
					nonce: p.nonce,
					responseUri,
					origin: signingOrigin,
					verifierJwkThumbprint: p.verifier_jwk_thumbprint || undefined,
					credentialsToInclude,
				},
			});
		} catch (err) {
			// An entry the signer cannot bind (an mdoc, a hash algorithm it lacks):
			// the engine tells the verifier invalid_transaction_data.
			if ((err as { code?: unknown })?.code === 'UNSUPPORTED_TRANSACTION_DATA') {
				return { vp_token: '', refusal: { code: 'UNSUPPORTED_TRANSACTION_DATA' } };
			}
			throw err;
		}
		// Released or timed out while the user was signing: the presentation
		// must not go out after the app reported the flow as ended.
		if (flow.ended || this.releasedFlows.has(flow.flowId)) throw new Error(RELEASED_FLOW_ERROR);
		// The DCQL vp_token object as JSON text: the engine passes it through.
		if (!response.vpToken) throw new Error('the sign handler returned no vp_token');
		return { vp_token: response.vpToken };
	}

	// ===== The offer and the client =====

	private engineKv(): EngineKeyValue {
		if (!this.kvStore) this.kvStore = createStorageKv(this.wasmStorage);
		return this.kvStore;
	}

	private engineFetch(): WasmEngineConfig['fetch'] {
		if (!this.engineFetchFn) {
			this.engineFetchFn = createDirectFetch({
				maxBatchSize: this.wasmOpts.maxBatchSize,
				onUnreachable: (host) => {
					// The flow in progress fails because of it: say so, rather
					// than the engine's generic network error.
					const id = this.lastStartedFlowId;
					const flow = id ? (this.vciFlows.get(id) ?? this.vpFlows.get(id)) : undefined;
					if (flow) flow.unreachableHost = host;
				},
			});
		}
		return this.engineFetchFn;
	}

	/** The offer object: parsed from the value, or fetched from credential_offer_uri. */
	private async readOffer(params: OID4VCIFlowParams): Promise<Record<string, unknown>> {
		let text: string;
		if (params.credentialOffer) {
			text = params.credentialOffer;
		} else {
			const uri = params.credentialOfferUri ?? '';
			if (!/^https:\/\//.test(uri)) throw new Error('credential_offer_uri must be an https URL');
			const res = await this.engineFetch()({
				method: 'GET',
				url: uri,
				headers: ['accept', 'application/json'],
				body: [],
			});
			if (res.status !== 200) throw new Error(`the credential offer could not be fetched (${res.status})`);
			text = new TextDecoder().decode(new Uint8Array(res.body));
		}
		let offer: unknown;
		try {
			offer = JSON.parse(text);
		} catch {
			throw new Error('the credential offer is not JSON');
		}
		if (!offer || typeof offer !== 'object' || typeof (offer as { credential_issuer?: unknown }).credential_issuer !== 'string') {
			throw new Error('the credential offer has no credential_issuer');
		}
		return offer as Record<string, unknown>;
	}

	/**
	 * The format of the offered configuration, from the issuer metadata
	 * (credential_configurations_supported). Best effort: undefined leaves the
	 * app to infer the format from the credential itself.
	 */
	private async configurationFormat(credentialIssuer: string, configurationId: string | undefined): Promise<string | undefined> {
		if (!configurationId) return undefined;
		try {
			const res = await this.engineFetch()({
				method: 'GET',
				url: issuerMetadataUrl(credentialIssuer),
				headers: ['accept', 'application/json'],
				body: [],
			});
			if (res.status !== 200) throw new Error(`issuer metadata ${res.status}`);
			const metadata = JSON.parse(new TextDecoder().decode(new Uint8Array(res.body)));
			const format = metadata?.credential_configurations_supported?.[configurationId]?.format;
			return typeof format === 'string' ? format : undefined;
		} catch (err) {
			// An issuer the browser cannot reach at all fails the issuance here:
			// the engine would only meet the same wall.
			if (err instanceof UnreachableFromBrowserError) throw err;
			logger.warn('[wasm] could not read the credential format from the issuer metadata', reason(err));
			return undefined;
		}
	}

	private async registeredClientId(credentialIssuer: unknown): Promise<string | undefined> {
		if (typeof credentialIssuer !== 'string' || !this.wasmOpts.getRegisteredClientId) {
			logger.debug('[wasm] no client_id lookup configured; the client_id is the redirect_uri');
			return undefined;
		}
		try {
			const clientId = await this.wasmOpts.getRegisteredClientId(credentialIssuer);
			if (clientId) {
				logger.debug('[wasm] client_id taken from the issuer record');
			} else {
				logger.warn('[wasm] no issuer record with a clientId; the client_id is the redirect_uri');
			}
			return clientId;
		} catch (err) {
			logger.warn('[wasm] registered client_id lookup failed; the client_id is the redirect_uri:', reason(err));
			return undefined;
		}
	}

	// ===== Engine and session =====

	private engine(): Promise<WasmEngine> {
		if (!this.enginePromise) {
			const config: WasmEngineConfig = {
				fetch: this.engineFetch(),
				pdp: plainPdp(createTrustPdp(this.wasmOpts.trustEvaluators)),
				kv: this.engineKv(),
				host: {
					// Every ask goes through toPlain: the adapter hands some as ES Maps.
					sign: (p) => this.hostSign(toPlain(p)),
					signingKey: (p) => this.hostSigningKey(toPlain(p)),
					txCode: (p) => this.hostTxCode(toPlain(p)),
					openAuthorization: (p) => this.hostOpenAuthorization(toPlain(p)),
					dpopProof: (p) => this.hostDpopProof(toPlain(p)),
					attestation: (p) => this.hostAttestation(toPlain(p)),
					// Every callback is provided: for a missing one the adapter builds a
					// refusal with new Function(), which the page's CSP (no
					// 'unsafe-eval') blocks at construction.
					match: (p) => this.hostMatch(toPlain(p)),
					consent: (p) => this.hostConsent(toPlain(p)),
					vp: (p) => this.hostVp(toPlain(p)),
				},
				onNotification: (text) => this.handleNotification(text),
			onStreamLost: (err) => this.handleEngineStreamLost(err),
			};
			const factory = this.wasmOpts.engineFactory ?? createWasmEngine;
			this.enginePromise = factory(config).catch((err) => {
				this.enginePromise = null;
				throw err;
			});
		}
		return this.enginePromise;
	}

	private ensureSession(): Promise<string> {
		if (!this.sessionPromise) {
			this.sessionPromise = (async () => {
				const engine = await this.engine();
				const created = await wmpCall(engine, 'wmp.session.create', {
					wmp: { version: '0.1', sender: 'wallet-frontend' },
					capabilities_offered: { flows: { max_concurrent: 4 }, credential_notification: {} },
					security: { mode: 'tls' },
				});
				const sessionId = created?.wmp?.session_id;
				if (typeof sessionId !== 'string' || !sessionId) throw new Error('The engine created no session');
				return sessionId;
			})().catch((err) => {
				this.sessionPromise = null;
				throw err;
			});
		}
		return this.sessionPromise;
	}

	// ===== Notifications from the engine =====

	private handleNotification(text: string): void {
		let message: { method?: string; params?: Record<string, unknown> };
		try {
			message = JSON.parse(text);
		} catch {
			return;
		}
		const params = message.params ?? {};
		logger.debug('[wasm] engine message', message.method, params.flow_id, params.step ?? '');
		const vpFlow = typeof params.flow_id === 'string' ? this.vpFlows.get(params.flow_id) : undefined;
		if (vpFlow) {
			this.handleVpNotification(vpFlow, message.method ?? '', params);
			return;
		}
		const flow = typeof params.flow_id === 'string' ? this.vciFlows.get(params.flow_id) : undefined;
		if (!flow) return; // a notification flow, or a flow that already ended

		switch (message.method) {
			case 'wmp.flow.progress':
				this.handleProgress(flow, String(params.step ?? ''), (params.payload ?? {}) as Record<string, unknown>);
				break;
			case 'wmp.flow.complete':
				this.handleComplete(flow, (params.result ?? {}) as Record<string, unknown>);
				break;
			case 'wmp.flow.error': {
				const data = (params.data ?? {}) as { reason?: unknown };
				this.endFlow(flow);
				if (flow.unreachableHost) {
					this.settle(flow, errorResult(UNREACHABLE_FROM_BROWSER, new UnreachableFromBrowserError(flow.unreachableHost).message));
					break;
				}
				this.settle(flow, errorResult(
					typeof data.reason === 'string' ? data.reason.toUpperCase() : `WMP_${params.code}`,
					typeof params.message === 'string' ? params.message : 'Issuance failed',
				));
				break;
			}
		}
	}

	private handleProgress(flow: VciFlow, step: string, payload: Record<string, unknown>): void {
		switch (step) {
			case 'offer_parsed':
				if (typeof payload.credential_issuer === 'string') flow.credentialIssuer = payload.credential_issuer;
				if (Array.isArray(payload.credential_configuration_ids)) {
					flow.configurationIds = payload.credential_configuration_ids.filter((id): id is string => typeof id === 'string');
				}
				break;
			case 'metadata_fetched':
				if (typeof payload.credential_issuer === 'string') flow.credentialIssuer = payload.credential_issuer;
				break;
			case 'authorization_required':
				if (typeof payload.authorization_url === 'string'
					&& typeof payload.state === 'string'
					&& typeof payload.code_verifier === 'string') {
					flow.authorization = {
						url: payload.authorization_url,
						state: payload.state,
						codeVerifier: payload.code_verifier,
					};
					flow.onAuthorization?.();
				}
				break;
			case 'deferred': {
				if (typeof payload.transaction_id === 'string') flow.transactionId = payload.transaction_id;
				// The engine now polls: wait for its whole budget, plus a margin.
				const interval = typeof payload.interval === 'number' && payload.interval > 0 ? payload.interval : 5;
				const attempts = typeof payload.max_attempts === 'number' && payload.max_attempts > 0 ? payload.max_attempts : 60;
				this.extendStep(flow, Math.min(DEFERRED_MAX_WAIT_MS, interval * attempts * 1000 + STEP_TIMEOUT_MS));
				break;
			}
		}
		// The verifier, PKCE verifier and tokens stay out of the app's progress events.
		this.emitWasmProgress({ flowId: flow.flowId, stage: step, payload: publicProgressPayload(payload) });
	}

	private handleComplete(flow: VciFlow, r: Record<string, unknown>): void {
		this.endFlow(flow);
		if (r.deferred === true) {
			// The engine's polling ended without the credential.
			this.settle(flow, errorResult('DEFERRED_NOT_READY',
				'The issuer has not issued the credential yet; try the offer again later'));
			return;
		}
		// Every credential the engine issued. A batch comes back in `credentials[]`,
		// each entry carrying its own value; an older engine put the single value
		// at the top level with the metadata in `credentials[0]`. Keeping only the
		// first entry would drop the rest of a batch while its keys were still
		// generated, so store them all.
		const rawEntries: Record<string, unknown>[] = Array.isArray(r.credentials)
			? (r.credentials as Record<string, unknown>[])
			: [];
		let entries = rawEntries.filter((e) => typeof e.credential === 'string' && e.credential !== '');
		if (!entries.length && typeof r.credential === 'string' && r.credential) {
			const meta = rawEntries[0] ?? {};
			entries = [{ ...meta, credential: r.credential, notification_id: r.notification_id ?? meta.notification_id }];
		}
		if (!entries.length) {
			this.settle(flow, errorResult('NO_CREDENTIAL', 'The issuer returned no credential'));
			return;
		}
		const settleWith = (fetchedFormat: string | undefined) => {
			const result = this.baseResult(flow);
			result.credentials = entries.map((e) => {
				const issued: IssuedCredential = { credential: e.credential as string };
				const format = (typeof e.format === 'string' && e.format ? e.format : undefined)
					?? flow.format ?? fetchedFormat;
				if (format) issued.format = format;
				if (typeof e.notification_id === 'string' && e.notification_id) issued.notificationId = e.notification_id;
				return issued;
			});
			this.settle(flow, result);
		};
		// A remote engine: the page did not read the issuer metadata before the
		// flow, and the app cannot always tell the format from the credential
		// (an mdoc's CBOR, most of all). Read it once for the batch, best effort,
		// only when neither the entry nor the flow already names a format. A batch
		// shares one configuration, so the first unresolved entry's id is enough.
		const needsFormat = entries.some((e) => !(typeof e.format === 'string' && e.format) && !flow.format);
		if (!needsFormat || !this.wasmOpts.remoteEngine) {
			settleWith(undefined);
			return;
		}
		const unresolved = entries.find((e) => !(typeof e.format === 'string' && e.format));
		const configurationId = typeof unresolved?.credential_configuration_id === 'string' && unresolved.credential_configuration_id
			? unresolved.credential_configuration_id
			: flow.configurationIds[0];
		this.remoteConfigurationFormat(flow.credentialIssuer, configurationId).then(settleWith);
	}

	/**
	 * The configuration's format from the issuer metadata, fetched from the page
	 * for a remote engine's completion. Never fails: undefined leaves the app to
	 * infer the format from the credential.
	 */
	private async remoteConfigurationFormat(credentialIssuer: string | undefined, configurationId: string | undefined): Promise<string | undefined> {
		if (!credentialIssuer || !configurationId) return undefined;
		try {
			const res = await fetch(issuerMetadataUrl(credentialIssuer), {
				headers: { accept: 'application/json' },
				credentials: 'omit',
			});
			if (!res.ok) return undefined;
			const metadata = await res.json();
			const format = metadata?.credential_configurations_supported?.[configurationId]?.format;
			return typeof format === 'string' ? format : undefined;
		} catch (err) {
			logger.warn('[wasm] could not read the credential format from the issuer metadata', reason(err));
			return undefined;
		}
	}

	private emitWasmProgress(event: OIDFlowProgressEvent): void {
		Array.from(this.wasmProgressCallbacks).forEach((cb) => {
			try { cb(event); } catch (err) { logger.error('[wasm] progress callback failed', err); }
		});
	}

	// ===== Host callbacks =====

	/** A fresh WSCD key for the next proof; its kid rides the sign ask. */
	private async hostSigningKey(p: EngineSigningKeyParams): Promise<{ jwk: Record<string, unknown> }> {
		if (this.releasedFlows.has(p.flow_id)) throw new Error(RELEASED_FLOW_ERROR);
		if (p.key_id) {
			// Renewal (re-signing with an existing key) is not started by this transport.
			throw new Error('signing with an existing key is not supported');
		}
		// The engine names the JWS algorithm from what the issuer accepts (ES256
		// for P-256, ES384 for P-384); older engines omit it and only ever meant
		// ES256. Generate the key for that algorithm, so an ES384-only issuer no
		// longer fails later with an unclear error at the sign step.
		const algorithm = keyAlgorithmOf(p.algorithm);
		const flow = this.flowFor(p.flow_id);
		// A key is only issued for a live flow, and recorded against it, so a
		// later signature can be checked to belong to a key this flow issued.
		if (!flow || flow.ended) throw new Error('no live issuance flow for this key');
		const wscd = this.requireWscd();
		const [keypair] = await wscd.generateKeypairs(1, algorithm);
		if (!keypair) throw new Error('the WSCD generated no key');
		flow.lastKid = keypair.kid;
		(flow.issuedKids ??= new Set()).add(keypair.kid);
		const { d: _d, ...publicJwk } = keypair.publicKey as Record<string, unknown>;
		return { jwk: { ...publicJwk, kid: keypair.kid } };
	}

	private async hostSign(p: EngineSignParams): Promise<{ signature: number[] }> {
		if (this.releasedFlows.has(p.flow_id)) throw new Error(RELEASED_FLOW_ERROR);
		if (p.algorithm !== 'ES256' && p.algorithm !== 'ES384') {
			throw new Error(`unsupported signing algorithm ${p.algorithm}`);
		}
		// The signature must belong to a live, named flow - no single-live-flow
		// fallback here, since a signature is key-proof material. An unknown
		// flow_id is refused rather than resolved to whatever flow happens to be
		// open.
		const flow = p.flow_id ? this.vciFlows.get(p.flow_id) : undefined;
		if (!flow || flow.ended) throw new Error('no live issuance flow for this signature');
		const kid = p.key_id || flow.lastKid;
		if (!kid) {
			// Without the signingKey callback the proof carries no key, and the
			// issuer cannot bind the credential: refuse rather than sign.
			throw new Error('no signing key for this proof (the engine adapter must support signingKey)');
		}
		// Only ever sign with a key this flow issued: a buggy or compromised
		// engine cannot name an existing credential's key to re-prove (and so
		// relink) it.
		if (!flow.issuedKids?.has(kid)) {
			throw new Error('refusing to sign with a key this flow did not issue');
		}
		// The engine signs only key proofs through this callback; the WSCD
		// checks the input is one, and that it names this key.
		const signingInput = new TextDecoder().decode(Uint8Array.from(p.to_sign));
		const signature = await this.requireWscd().signOpenid4vciProofJwt(kid, signingInput);
		// Released or timed out while signing: the proof is not handed over.
		if (this.releasedFlows.has(p.flow_id) || flow.ended) throw new Error(RELEASED_FLOW_ERROR);
		return { signature: Array.from(signature) };
	}

	/**
	 * The engine needs the offer's transaction code (it asks with the token
	 * step's id, so the flow is the single live one). The app's call resolves
	 * here so it can prompt; the ask stays open until the code comes back.
	 */
	private hostTxCode(p: { flow_id: string }): Promise<string> {
		const flow = this.flowFor(p.flow_id);
		if (!flow || flow.ended) return Promise.reject(new Error('no issuance flow for this transaction code'));
		return new Promise<string>((resolve, reject) => {
			flow.txCodeAnswer = (code) => (code === null ? reject(new Error('transaction code declined')) : resolve(code));
			flow.txCodeTimer = setTimeout(() => {
				logger.warn('[wasm] no transaction code in time; declining the offer');
				this.respondTxCode(flow, null);
			}, STEP_TIMEOUT_MS);
			const result = this.baseResult(flow);
			result.preAuthorizedCode = flow.preAuthorizedCode ?? flow.flowId;
			result.txCode = flow.txCodeConfig ?? {};
			this.settle(flow, result);
		});
	}

	/** The engine opens the authorization: hand the URL to the app, which navigates. */
	private async hostOpenAuthorization(p: { flow_id: string; url: string }): Promise<void> {
		// In a presentation this is the verifier's redirect after the response:
		// kept for the completion; the app navigates (and sanitizes it).
		const vpFlow = this.vpFlows.get(p.flow_id);
		if (vpFlow) {
			vpFlow.redirectUri = p.url;
			return;
		}
		const flow = this.flowFor(p.flow_id);
		if (!flow) throw new Error('no issuance flow for this authorization');
		// The state and the PKCE verifier come in the authorization_required
		// notification; the engine also stashed them in the kv before this call,
		// which serves when the notification does not arrive.
		const auth = flow.authorization
			?? await this.awaitAuthorization(flow)
			?? await this.authorizationFromStash(flow.flowId, p.url);
		if (!auth || auth.url !== p.url) {
			throw new Error('the authorization request was not announced');
		}

		const pending: PendingAuthorization = {
			flowId: flow.flowId,
			state: auth.state,
			credentialIssuer: flow.credentialIssuer,
			configurationId: flow.configurationIds[0],
			format: flow.format,
			savedAt: Date.now(),
		};
		this.wasmStorage.setItem(PENDING_AUTHORIZATION_KEY, JSON.stringify(pending));

		const result = this.baseResult(flow);
		result.authorizationRequired = true;
		result.authorizationUrl = auth.url;
		result.codeVerifier = auth.codeVerifier;
		result.issuerState = auth.state;
		// This page is about to leave; the resume runs on a new engine session.
		this.endFlow(flow);
		this.settle(flow, result);
	}

	/** The state and PKCE verifier from the engine's own authorization stash. */
	private async authorizationFromStash(flowId: string, url: string): Promise<VciFlow['authorization']> {
		const raw = await this.engineKv().get(ENGINE_STASH_KEY(flowId));
		if (!raw) return undefined;
		try {
			const stash = JSON.parse(raw) as { state?: unknown; code_verifier?: unknown };
			if (typeof stash.state !== 'string' || typeof stash.code_verifier !== 'string') return undefined;
			logger.warn('[wasm] authorization_required was not notified; using the engine stash');
			return { url, state: stash.state, codeVerifier: stash.code_verifier };
		} catch {
			return undefined;
		}
	}

	private awaitAuthorization(flow: VciFlow): Promise<VciFlow['authorization']> {
		return new Promise((resolve) => {
			const timer = setTimeout(() => {
				flow.onAuthorization = undefined;
				resolve(flow.authorization);
			}, AUTHORIZATION_ANNOUNCE_TIMEOUT_MS);
			flow.onAuthorization = () => {
				clearTimeout(timer);
				flow.onAuthorization = undefined;
				resolve(flow.authorization);
			};
		});
	}

	/** Client-held DPoP through the app's sign handler; a refusal falls back to the engine's key. */
	private async hostDpopProof(p: EngineDpopProofParams): Promise<{ proof: string }> {
		const response = await this.callSignHandler({
			flowId: p.flow_id,
			messageId: `dpop-${crypto.randomUUID()}`,
			action: 'sign_client_auth',
			params: {
				htm: p.htm,
				htu: p.htu,
				dpopNonce: p.nonce || undefined,
				ath: p.access_token ? await accessTokenHash(p.access_token) : undefined,
				// The algorithms the engine negotiated with the AS (empty/absent =
				// unconstrained), so the sign handler can decline a key that signs
				// none of them. Honouring the decline arrives with the 0.19 bump.
				...(p.algorithms?.length ? { algorithms: p.algorithms } : {}),
			},
		});
		if (!response.dpopProof) throw new Error('no DPoP proof from the sign handler');
		return { proof: response.dpopProof };
	}

	/** The wallet attestation (WIA + PoP); a refusal lets the engine go on without it. */
	private async hostAttestation(p: EngineAttestationParams): Promise<{ wia: string; pop: string }> {
		const response = await this.callSignHandler({
			flowId: p.flow_id,
			messageId: `wia-${crypto.randomUUID()}`,
			action: 'sign_client_auth',
			params: {
				audience: p.audience,
				issuer: p.client_id,
				attestationChallenge: p.challenge || undefined,
				// The algorithms the engine negotiated for the attestation PoP
				// (empty/absent = unconstrained). Honouring a PoP key that signs
				// none of them (omit the pair) arrives with the 0.19 bump.
				...(p.algorithms?.length ? { algorithms: p.algorithms } : {}),
			},
		});
		if (!response.clientAttestation || !response.clientAttestationPoP) {
			throw new Error('no wallet attestation from the sign handler');
		}
		return { wia: response.clientAttestation, pop: response.clientAttestationPoP };
	}

	private async callSignHandler(request: SignHandlerRequest): Promise<SignResponse> {
		const [handler] = Array.from(this.wasmSignHandlers);
		if (!handler) throw new Error('no sign handler registered');
		return handler(request);
	}

	private requireWscd(): IWscdManagerClient {
		const wscd = this.wasmOpts.getWscd();
		if (!wscd) throw new Error('the WSCD manager is not ready');
		return wscd;
	}

	private takePending(): PendingAuthorization | null {
		const raw = this.wasmStorage.getItem(PENDING_AUTHORIZATION_KEY);
		this.wasmStorage.removeItem(PENDING_AUTHORIZATION_KEY);
		if (!raw) return null;
		try {
			const p = JSON.parse(raw) as PendingAuthorization;
			if (typeof p.flowId !== 'string' || typeof p.state !== 'string') return null;
			if (typeof p.savedAt !== 'number' || Date.now() - p.savedAt > PENDING_MAX_AGE_MS) return null;
			return p;
		} catch {
			return null;
		}
	}
}

const PRE_AUTHORIZED_GRANT = 'urn:ietf:params:oauth:grant-type:pre-authorized_code';

/** The offer's pre-authorized code and tx_code description (OID4VCI 1.0 §4.1.1). */
export function preAuthorizedGrant(offer: Record<string, unknown>): { code: string; txCode?: OID4VCITxCode } | undefined {
	const grant = (offer.grants as Record<string, unknown> | undefined)?.[PRE_AUTHORIZED_GRANT] as
		{ 'pre-authorized_code'?: unknown; tx_code?: { input_mode?: unknown; length?: unknown; description?: unknown } } | undefined;
	const code = grant?.['pre-authorized_code'];
	if (typeof code !== 'string' || !code) return undefined;
	const tx = grant?.tx_code;
	if (!tx || typeof tx !== 'object') return { code };
	return {
		code,
		txCode: {
			...(typeof tx.input_mode === 'string' ? { inputMode: tx.input_mode } : {}),
			...(typeof tx.length === 'number' ? { length: tx.length } : {}),
			...(typeof tx.description === 'string' ? { description: tx.description } : {}),
		},
	};
}

/** The PDP over plain requests (the adapter may hand nested JSON as Maps). */
function plainPdp(pdp: WasmEngineConfig['pdp']): WasmEngineConfig['pdp'] {
	return { evaluate: (request) => pdp.evaluate(toPlain(request)) };
}

/** The JWS algorithms the WSCD can make and sign holder keys for. */
const SUPPORTED_KEY_ALGORITHMS: readonly WscdKeyAlgorithm[] = ['ES256', 'ES384'];

/**
 * The engine's requested key algorithm as a WscdKeyAlgorithm. Older engines
 * omit it and only ever meant ES256; anything the WSCD cannot make is refused
 * rather than silently answered with an ES256 key the issuer would reject.
 */
function keyAlgorithmOf(algorithm: string | undefined): WscdKeyAlgorithm {
	if (algorithm === undefined) return 'ES256';
	if ((SUPPORTED_KEY_ALGORITHMS as readonly string[]).includes(algorithm)) {
		return algorithm as WscdKeyAlgorithm;
	}
	throw new Error(`unsupported key algorithm ${algorithm}`);
}

function errorResult(code: string, message: string): OID4VCIFlowResult {
	return { success: false, error: { code, message } };
}

function vpError(code: string, message: string, details?: Record<string, unknown>): OID4VPFlowResult {
	return { success: false, error: { code, message, ...(details ? { details } : {}) } };
}

/** The engine's verifier as the app's consent screen shows it. */
export function toVerifierInfo(v: EngineVerifierInfo, dcqlQuery?: Record<string, unknown> | null): OID4VPVerifierInfo {
	const prefix = /^([a-z0-9_]+):/.exec(v.client_id ?? '')?.[1];
	const purpose = (dcqlQuery as { credential_sets?: Array<{ purpose?: unknown }> } | null | undefined)?.credential_sets?.[0]?.purpose;
	return {
		name: v.name || v.client_id,
		domain: v.domain || undefined,
		logo: v.logo_uri || undefined,
		clientIdScheme: prefix === 'decentralized_identifier' ? 'did' : prefix,
		trustFramework: v.framework || undefined,
		reason: v.reason || undefined,
		// The engine stops an untrusted verifier before the match ask.
		trusted: v.trusted === true,
		trustedStatus: v.trusted === true ? 'trusted' : 'untrusted',
		...(typeof purpose === 'string' ? { purpose } : {}),
	};
}

/**
 * The engine's DC API response as the channel returns it. The engine hands an
 * unencrypted vp_token over as the DCQL object's JSON text; the DC API
 * response carries the object (OpenID4VP 1.0 §8.4).
 */
function dcApiPayload(value: unknown): Record<string, unknown> | undefined {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
	const payload = { ...(value as Record<string, unknown>) };
	if (typeof payload.vp_token === 'string') {
		try {
			const parsed = JSON.parse(payload.vp_token);
			if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) payload.vp_token = parsed;
		} catch {
			// a single token, not the DCQL object: left as it is
		}
	}
	return payload;
}

/** An opaque handle tying the vp ask to the selection it was answered with. */
function newSelectionHandle(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(16));
	return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function meta(sessionId: string): { session_id: string; version: string } {
	return { session_id: sessionId, version: '0.1' };
}

function reason(err: unknown): string {
	if (isWmpEngineError(err)) {
		return typeof err.data?.reason === 'string' ? err.data.reason : err.message;
	}
	return err instanceof Error ? err.message : String(err);
}

/**
 * The issuer metadata URL (OID4VCI 1.0 §12.2.2): the well-known segment goes
 * between the host and any path of the issuer identifier.
 */
export function issuerMetadataUrl(credentialIssuer: string): string {
	const url = new URL(credentialIssuer);
	const path = url.pathname.replace(/\/+$/, '');
	return `${url.origin}/.well-known/openid-credential-issuer${path}`;
}

async function accessTokenHash(accessToken: string): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(accessToken)));
	let binary = '';
	digest.forEach((b) => { binary += String.fromCharCode(b); });
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
