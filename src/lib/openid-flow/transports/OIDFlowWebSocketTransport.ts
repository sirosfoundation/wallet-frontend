/**
 * WebSocket Transport
 *
 * This transport implementation connects to the wallet backend via WebSocket
 * for orchestrating OID4VCI and OID4VP flows. The backend handles all external
 * HTTP requests and sends progress updates back through the WebSocket.
 *
 * Benefits over HTTP proxy:
 * - Lower latency (persistent connection)
 * - Real-time progress updates
 * - Server can orchestrate multi-step flows
 * - Better error handling with flow state
 */

import { TrustStatus as TrustStatusEnum } from 'wallet-common';
import { ClientHeldEncryptionKeys, buildJarmResponse, carriesLegacySecretMember, verifierJwkThumbprint } from '../encryption';
import type {
	CredentialResponseEncryptionRequest,
	DecryptedCredentialResponse,
	GeneratedResponseKey,
	VerifierResponseEncryption,
} from '../encryption';
import type { JWK } from 'jose';
import type { IOIDFlowTransport } from '../types/IOIDFlowTransport';
import type {
	OIDFlowRequest,
	OIDFlowResponse,
	OIDFlowProgressEvent
} from '../types/OIDFlowTypes';
import { protectedOpening } from '../types/OID4VCITypes';
import type { CredentialNotificationEvent, OID4VCIFlowParams, OID4VCIFlowResult } from '../types/OID4VCITypes';
import type {
	OID4VPFlowParams,
	OID4VPFlowResult,
	OID4VPVerifiedRequest,
	OID4VPVerifierInfo,
} from '../types/OID4VPTypes';
import type { CredentialsMatchedResult } from '@/lib/services/CredentialMatchingService';
import type { ClaimPath } from '@/lib/verifiable-credentials/types';
import type { ZkpQueryFacts } from '@/lib/zkp-service/types';
import { logger } from '@/logger';
import { TrustEvaluators, TrustStatus } from '../types';
import { DcqlQuery } from 'dcql';
import { ClientHeldEncryptionError, LEGACY_SECRET_MEMBER, OIDFlowError } from '../errors';
import { ZKP_REQ_FORMAT, ZKP_REQ_REFUSED, requestsZkpReq, zkpReqRefusal } from '../utils/zkp-req-policy';

/**
 * Pending request waiting for a response
 */
interface PendingRequest<T = unknown> {
	resolve: (response: T) => void;
	reject: (error: Error) => void;
	flowId: string;
	timeout: ReturnType<typeof setTimeout>;
}

/**
 * WebSocket message from server
 */
interface ServerMessage {
	flow_id?: string;  // snake_case from backend
	flowId?: string;   // camelCase for backwards compat
	type: string;
	[key: string]: unknown;
}

/**
 * One result of a `flow_complete`, as the engine sent it.
 */
type CompletionEntry = Record<string, unknown> & { [protectedOpening]?: IssuedCredential[typeof protectedOpening] };

type IssuedCredential = NonNullable<OID4VCIFlowResult['credentials']>[number];

interface ConfigurationRefusal {
	credential_configuration_id: string;
	code: string;
	error: string;
}

interface ProofTypeConfig {
	key_attestations_required?: Record<string, unknown> | null;
	proof_signing_alg_values_supported: string[];
}

interface ProofTypesSupported {
	jwt?: ProofTypeConfig;
	attestation?: ProofTypeConfig;
	cwt?: ProofTypeConfig;
}

/**
 * Sign request from server
 */
/**
 * At most this many flows are tracked; the oldest is aborted and forgotten first.
 */
const MAX_TRACKED_FLOWS = 64;

const RELEASED_FLOW_ERROR = 'The flow was released locally';

const SUPERSEDED_KEY_ERROR = 'The response encryption key was superseded by a newer request';

/** The sign actions a registered sign handler serves (decrypt_credential_response is the transport's own). */
export type SignHandlerAction = 'generate_proof' | 'sign_presentation' | 'sign_client_auth';

export interface SignRequest {
	flowId: string;
	messageId: string;
	action: SignHandlerAction | 'decrypt_credential_response';
	params: {
		audience?: string;
		nonce?: string;
		issuer?: string;
		proofType?: string;
		proofTypesSupported?: ProofTypesSupported;
		count?: number;
		credentialsToInclude?: Array<{
			credentialId: string;
			credentialQueryId?: string;
			disclosedClaims?: ClaimPath[];
			credentialRaw?: string;
			/** The query half of the presenter's inputs, for a `zkp_req` query. */
			zkpReq?: ZkpQueryFacts;
			/** The seed delivered with that credential. */
			zkpSeed?: Uint8Array;
		}>;
		responseUri?: string;
		verifierJwkThumbprint?: string;
		htm?: string;
		htu?: string;
		dpopNonce?: string;
		ath?: string;
		keyId?: string;
		attestationChallenge?: string;
		/** generate_proof: the issuer's response encryption, when the wallet should hold the key. */
		credentialResponseEncryption?: CredentialResponseEncryptionRequest;
		/** decrypt_credential_response: the issuer's compact JWE. Never logged. */
		jwe?: string;
		/** decrypt_credential_response: whether this answers a deferred-credential poll. */
		deferred?: boolean;
		/**
		 * Which configuration a key or JWE is for; older engines omit it.
		 */
		credentialConfigurationId?: string;
		/** sign_presentation (direct_post.jwt only): the verifier's key and algorithms, resolved by the engine. */
		responseEncryption?: VerifierResponseEncryption;
		/** sign_presentation: the verifier request's `state`, when it had one. */
		state?: string;
		/** sign_presentation: what the engine validated about the verifier's request. */
		verifiedRequest?: OID4VPVerifiedRequest;
	};
}

/**
 * Individual proof object for OID4VCI
 */
export interface ProofObject {
	proof_type: 'jwt' | 'cwt' | 'attestation';
	jwt?: string;
	cwt?: string;
	attestation?: string;
}

/**
 * Sign response to send back to server
 */
export interface SignResponse {
	proofJwt?: string;       // single proof (legacy)
	proofs?: ProofObject[];  // batch proofs
	vpToken?: string;
	clientAttestation?: string;
	clientAttestationPoP?: string;
	dpopKeyId?: string;
	dpopProof?: string;
	/** generate_proof: the public JWK of the key the wallet will decrypt the issuer's response with. */
	credentialResponseEncryptionJwk?: JWK;
	/** decrypt_credential_response: the only fields of the decrypted response the engine is told about. */
	transactionId?: string;
	interval?: number;
	/** decrypt_credential_response: how many credentials the decrypted response issued. */
	credentialCount?: number;
	/** sign_presentation (direct_post.jwt): the compact JWE the engine posts as `response`. */
	responseJwe?: string;
}

/**
 * Sign request handler callback type
 */
/** A sign request as a registered handler sees it: never the transport-only decrypt action. */
export type SignHandlerRequest = SignRequest & { action: SignHandlerAction };

export type SignRequestHandler = (request: SignHandlerRequest) => Promise<SignResponse>;

/**
 * Credential match request from server
 * Sent when server needs client to match credentials locally for privacy
 */
export interface MatchRequest {
	flowId: string;
	messageId: string;
	dcqlQuery: DcqlQuery.Input;
}

/**
 * Credential match response to send back to server.
 * Re-uses CredentialsMatchedResult shape from CredentialMatchingService.
 */
export type MatchResponse = CredentialsMatchedResult;

/**
 * Match request handler callback type
 */
export type MatchRequestHandler = (request: MatchRequest) => Promise<MatchResponse>;

// Short because engines without no-match handling never answer.
const NO_MATCH_RESPONSE_TIMEOUT_MS = 10000;

/**
 * Flow action message to send to server
 */
export interface FlowAction {
	flowId: string;
	action: string;
	payload: Record<string, unknown>;
}

/**
 * WebSocket Transport implementation
 */
export class OIDFlowWebSocketTransport implements IOIDFlowTransport {
	private ws: WebSocket | null = null;
	private wsUrl: string;
	private authToken: string;
	private tenantId: string;

	private currentFlowId: string | null = null;

	private pending = new Map<string, PendingRequest>();
	private progressCallbacks = new Set<(event: OIDFlowProgressEvent) => void>();
	private errorCallbacks = new Set<(error: Error) => void>();
	private signHandlers = new Set<SignRequestHandler>();
	private matchHandlers = new Set<MatchRequestHandler>();
	private vpCredentialCache = new Map<
		string,
		{
			credentialRaw: string;
			disclosedClaims: ClaimPath[];
			zkpReq?: ZkpQueryFacts;
			zkpSeed?: Uint8Array;
		}
	>();
	/** Client-held OID4VCI response-encryption keys and what they decrypted, per flow. */
	private responseKeys = new ClientHeldEncryptionKeys();
	/**
	 * Keyed by completed entry, so no engine value can pose as decrypted.
	 * Presence alone marks an entry as encrypted, even with no metadata.
	 */
	#decryptedMetadata = new WeakMap<object, Record<string, unknown> | undefined>();
	/**
	 * One abort controller per flow. Releasing a flow aborts it; every operation keeps the signal it
	 * started with and checks it before answering the engine, so nothing can undo the release.
	 * Bounded; forgotten when the engine ends the flow or the socket closes.
	 */
	#flowAborts = new Map<string, AbortController>();
	/** Flows whose DCQL asks for a zkp_req presentation: their sign request is held to the same policy. */
	private zkpReqFlows = new Map<string, {
		request?: OID4VPVerifiedRequest;
		queries: Array<Record<string, unknown>>;
	}>();

	private reconnectAttempts = 0;
	private maxReconnectAttempts = 5;
	private reconnectDelay = 1000;
	private requestTimeout = 60000; // 60 seconds

	private connectionPromise: Promise<void> | null = null;

	private trustEvaluators: TrustEvaluators;

	private authFailed = false;

	constructor(wsUrl: string, authToken: string, tenantId: string = 'default', trustEvaluators?: TrustEvaluators) {
		this.wsUrl = wsUrl;
		this.authToken = authToken;
		this.tenantId = tenantId;
		// No evaluator supplied means no PDP to ask, which TrustTypes defines as
		// `unknown` rather than a rejection. `trusted` stays false either way.
		this.trustEvaluators = trustEvaluators ?? {
			evaluateIssuerTrust: async () => ({
				trusted: false,
				status: TrustStatusEnum.UNKNOWN,
			}),
			evaluateVerifierTrust: async () => ({
				trusted: false,
				status: TrustStatusEnum.UNKNOWN,
			}),
		};
	}

	// ===== Connection Lifecycle =====

	async connect(): Promise<void> {
		// If already connecting, return the existing promise
		if (this.connectionPromise) {
			return this.connectionPromise;
		}

		// If already connected, return immediately
		if (this.isConnected()) {
			return Promise.resolve();
		}

		this.connectionPromise = new Promise((resolve, reject) => {
			try {
				const url = new URL(this.wsUrl);
				url.searchParams.set('tenant_id', this.tenantId);

				logger.debug('WebSocket connect attempt', {
					hasAuthToken: !!this.authToken,
					tenantId: this.tenantId,
					reconnectAttemptsUsed: this.reconnectAttempts,
					maxReconnectAttempts: this.maxReconnectAttempts,
					visibilityState: typeof document !== 'undefined' ? document.visibilityState : 'unknown',
					online: typeof navigator !== 'undefined' ? navigator.onLine : undefined,
				});

				this.ws = new WebSocket(url);

				this.ws.onopen = () => {
					logger.debug('WebSocket connected, sending handshake', {
						hasAuthToken: !!this.authToken,
						tenantId: this.tenantId,
						pendingRequests: this.pending.size,
					});

					// Send auth token as first message for security (avoids logging in URL)
					try {
						if (this.ws && this.ws.readyState === WebSocket.OPEN) {
							this.ws.send(
								JSON.stringify({
									type: 'handshake',
									app_token: this.authToken,
								})
							);
						}
					} catch (e) {
						logger.error('Failed to send auth message over WebSocket:', e);
					}
					this.reconnectAttempts = 0;
					this.connectionPromise = null;
					resolve();
				};

				this.ws.onerror = (event) => {
					logger.error('WebSocket error:', {
						event,
						readyState: this.ws?.readyState,
						visibilityState: typeof document !== 'undefined' ? document.visibilityState : 'unknown',
						online: typeof navigator !== 'undefined' ? navigator.onLine : undefined,
						reconnectAttemptsUsed: this.reconnectAttempts,
					});
					this.connectionPromise = null;
					reject(new Error('WebSocket connection failed'));
				};

				this.ws.onmessage = (event) => {
					try {
						const message = JSON.parse(event.data) as ServerMessage;
						this.handleMessage(message);
					} catch (e) {
						logger.error('Failed to parse WebSocket message:', e);
					}
				};

				this.ws.onclose = (event) => {
					this.handleDisconnect(event);
				};
			} catch (error) {
				this.connectionPromise = null;
				reject(error);
			}
		});

		return this.connectionPromise;
	}

	async disconnect(): Promise<void> {
		if (this.ws) {
			// Cancel all pending requests
			Array.from(this.pending.entries()).forEach(([id, pending]) => {
				clearTimeout(pending.timeout);
				pending.reject(new Error('WebSocket disconnected'));
			});
			this.pending.clear();

			this.ws.close(1000, 'Client disconnect');
			this.ws = null;
		}
		this.currentFlowId = null;
		this.connectionPromise = null;
		this.vpCredentialCache.clear();
		this.responseKeys.clear();
		this.#abortAllFlows();
		this.zkpReqFlows.clear();
	}

	/**
	 * The wallet's zkp_req policy for one consumption point: remembers the flow as a zkp_req flow
	 * when its DCQL asks for one, and returns the reason to refuse it, or null.
	 */
	private zkpReqRefusalOf(flowId: string, dcqlQuery: unknown, verifiedRequest: unknown): string | null {
		if (!requestsZkpReq(dcqlQuery)) {
			return null;
		}
		const request = mapVerifiedRequest(verifiedRequest);
		// The engine delivers identical verified inputs to matching and selection.
		// A later progress message must not replace the request under an existing consent.
		if (!this.zkpReqFlows.has(flowId)) {
			const { credentials } = dcqlQuery as { credentials: Array<Record<string, unknown>> };
			this.zkpReqFlows.set(flowId, { request, queries: credentials });
		}
		return zkpReqRefusal(request, 'not-yet-known');
	}

	/** Tell the engine the wallet declines the request (it answers the verifier access_denied). */
	private declineFlow(flowId: string, reason: string): void {
		this.ws?.send(JSON.stringify({
			type: 'flow_action',
			flow_id: flowId,
			action: 'decline',
			timestamp: new Date().toISOString(),
			payload: { reason },
		}));
	}

	/**
	 * An empty answer is still sent: the engine refuses it at once
	 * instead of waiting out its timeout.
	 */
	#selectAllCredentialConfigurations(flowId: string, availableCredentials: unknown): void {
		const credentialConfigurationIds = Array.isArray(availableCredentials)
			? availableCredentials
				.map((available) => (available as { id?: unknown } | null)?.id)
				.filter((id): id is string => typeof id === 'string' && id !== '')
			: [];
		if (credentialConfigurationIds.length === 0) {
			logger.warn('The engine asked for a credential selection without offering any configuration');
		}
		this.ws?.send(JSON.stringify({
			type: 'flow_action',
			flow_id: flowId,
			action: 'select_credential',
			timestamp: new Date().toISOString(),
			payload: { credential_configuration_ids: credentialConfigurationIds },
		}));
	}

	/**
	 * The wallet aborted or cancelled the flow in progress locally: drop its response-encryption
	 * key and decrypted response now, instead of leaving them until the engine ends the flow or
	 * the socket closes.
	 */
	releaseFlow(): void {
		const flowId = this.currentFlowId;
		if (!flowId) {
			return;
		}
		this.forgetFlow(flowId);
		// Settle that flow's own pending request; nothing a newer flow holds is touched.
		const pending = this.pending.get(flowId);
		if (pending) {
			clearTimeout(pending.timeout);
			this.pending.delete(flowId);
			pending.reject(new Error(RELEASED_FLOW_ERROR));
		}
	}

	/**
	 * Detach a flow the wallet is done with (released locally, or refused by policy) from the active
	 * context: a flow started next gets a fresh id instead of inheriting this one, its key and policy
	 * marker are dropped, and it is remembered (bounded) so that late sign, decrypt and match requests
	 * for it are refused. Only this flow's own entries are touched.
	 */
	private forgetFlow(flowId: string): void {
		if (this.currentFlowId === flowId) {
			this.vpCredentialCache.clear();
			this.currentFlowId = null;
		}
		this.zkpReqFlows.delete(flowId);
		this.responseKeys.drop(flowId);
		this.#flowController(flowId).abort();
	}

	/**
	 * The flow's abort controller, created on first use. An operation takes its signal once, when it
	 * starts, so that forgetting the controller later cannot un-cancel the operation.
	 */
	#flowController(flowId: string): AbortController {
		let controller = this.#flowAborts.get(flowId);
		if (!controller) {
			if (this.#flowAborts.size >= MAX_TRACKED_FLOWS) {
				const oldest = this.#flowAborts.keys().next().value;
				if (oldest !== undefined) {
					// Fail closed: a forgotten flow could no longer be released.
					this.#endFlow(oldest);
				}
			}
			controller = new AbortController();
			this.#flowAborts.set(flowId, controller);
		}
		return controller;
	}

	/**
	 * The flow is over: whatever still runs for it must not answer success, and it is forgotten.
	 */
	#endFlow(flowId: string): void {
		this.#flowAborts.get(flowId)?.abort();
		this.#flowAborts.delete(flowId);
	}

	#abortAllFlows(): void {
		for (const controller of this.#flowAborts.values()) {
			controller.abort();
		}
		this.#flowAborts.clear();
	}

	/**
	 * Reset the reconnect attempt counter so that a manually-triggered reconnect
	 * (e.g. from visibilitychange / online events) gets a fresh retry budget.
	 * Without this, once the 5 automatic retries are exhausted the transport
	 * stops retrying automatically, even though it can still be reconnected
	 * manually if the backend comes back a few seconds later.
	 */
	resetReconnectAttempts(): void {
		this.reconnectAttempts = 0;
	}

	isConnected(): boolean {
		return this.ws?.readyState === WebSocket.OPEN;
	}

	// ===== OID4VCI Flow =====

	async startOID4VCIFlow(params: OID4VCIFlowParams): Promise<OID4VCIFlowResult> {
		// Determine which phase of the flow we're in based on params

		// Resumption: same-tab redirect returned with auth code
		// We have both the saved offer AND the authorization code from the redirect URL
		if (params.authorizationCode && params.credentialOffer) {
			const response = await this.send({
				type: 'flow_start',
				protocol: 'oid4vci',
				offer: params.credentialOffer,
				redirect_uri: params.redirectUri,
				auth_code: params.authorizationCode,
				code_verifier: params.codeVerifier,
				state: params.state,
				iss: params.authorizationResponseIssuer,
				authorization_context: params.authorizationContext,
			});

			return this.mapOID4VCIResponse(response);
		}

		if (params.credentialOfferUri || params.credentialOffer) {
			// Phase 1: Start flow with credential offer
			const response = await this.send({
				type: 'flow_start',
				protocol: 'oid4vci',
				credential_offer_uri: params.credentialOfferUri,
				offer: params.credentialOffer,
				redirect_uri: params.redirectUri,  // Include redirect URI for authorization code flow continuation
				// Wire names match go-wallet-backend's FlowStartMessage exactly
				// (internal/engine/messages.go) - see OID4VCITypes.ts for why
				// these are generated transport-agnostically, once, upstream
				// of this WebSocket-specific encoding.
				client_attestation: params.clientAttestation,
				client_attestation_pop: params.clientAttestationPoP,
			});

			return this.mapOID4VCIResponse(response);
		}

		if (params.holderBinding && params.credentialConfigurationId) {
			// Phase 2: User consented, provide holder binding
			const response = await this.send({
				type: 'flow_action',
				action: 'consent',
				payload: {
					holder_public_key: params.holderBinding.publicKeyJwk,
					holder_binding_method: params.holderBinding.method,
					credential_configuration_id: params.credentialConfigurationId,
				},
			});

			return this.mapOID4VCIResponse(response);
		}

		if (params.authorizationCode) {
			// Phase 3: Authorization code received
			const response = await this.send({
				type: 'flow_action',
				action: 'authorization_complete',
				payload: {
					code: params.authorizationCode,
					code_verifier: params.codeVerifier,
					state: params.state,
					iss: params.authorizationResponseIssuer,
				},
			});

			return this.mapOID4VCIResponse(response);
		}

		if (params.preAuthorizedCode) {
			// Pre-authorized flow
			const response = await this.send({
				type: 'flow_action',
				action: 'provide_pin',
				payload: {
					pre_authorized_code: params.preAuthorizedCode,
					tx_code: params.txCodeInput,
				},
			});

			return this.mapOID4VCIResponse(response);
		}

		throw new Error('Invalid OID4VCI flow params: no valid entry point or continuation');
	}

	/**
	 * Send an OID4VCI §11 credential lifecycle notification to the backend.
	 * Fire-and-forget over the existing WebSocket connection. The backend
	 * forwards it to the issuer's notification endpoint using the ephemeral
	 * issuance credentials retained in memory for the given flow.
	 */
	sendCredentialNotification(flowId: string, notificationId: string, event: CredentialNotificationEvent): void {
		if (!this.isConnected()) {
			logger.debug('Dropping credential notification: transport not connected');
			return;
		}
		try {
			this.ws!.send(JSON.stringify({
				type: 'credential_notification',
				flow_id: flowId,
				notification_id: notificationId,
				event,
			}));
		} catch (e) {
			logger.error('Failed to send credential notification:', e);
		}
	}

	private mapOID4VCIResponse(response: ServerMessage): OID4VCIFlowResult {
		if (response.type === 'error' || response.type === 'flow_error') {
			return {
				success: false,
				error: {
					code: (response.error as { code?: string })?.code ?? 'UNKNOWN_ERROR',
					message: (response.error as { message?: string })?.message ?? 'Unknown error',
				},
			};
		}

		// A superseded secret member is refused, never ignored. Decrypted
		// metadata was checked at decrypt, and its frame copy is stripped.
		const resultMetadata = Array.isArray(response.credentials)
			? (response.credentials as Array<Record<string, unknown> | null>).map(
					(entry) => entry?.credential_metadata,
				)
			: [];
		if (
			[response.credential_metadata, ...resultMetadata].some(
				carriesLegacySecretMember,
			)
		) {
			logger.warn(
				'Refusing a credential response that carries a superseded secret member',
			);
			return {
				success: false,
				error: {
					code: LEGACY_SECRET_MEMBER,
					message: 'The credential response carries a superseded secret member',
				},
			};
		}


		// Map server response to OID4VCIFlowResult
		const result: OID4VCIFlowResult = {
			success: true,
		};

		const payload = response.payload as Record<string, unknown> | undefined;

		// Metadata phase
		if (payload?.issuer_metadata) {
			result.issuerMetadata = payload.issuer_metadata as OID4VCIFlowResult['issuerMetadata'];
		}
		if (payload?.credential_configurations) {
			result.credentialConfigurations = payload.credential_configurations as OID4VCIFlowResult['credentialConfigurations'];
		}
		if (payload?.selected_credential_configuration_id) {
			result.selectedCredentialConfigurationId = payload.selected_credential_configuration_id as string;
		} else if (response.selected_credential_configuration_id) {
			result.selectedCredentialConfigurationId = response.selected_credential_configuration_id as string;
		}

		// Authorization
		if (payload?.authorization_required !== undefined) {
			result.authorizationRequired = payload.authorization_required as boolean;
		}
		if (payload?.authorization_url) {
			result.authorizationUrl = payload.authorization_url as string;
		}
		if (payload?.code_verifier) {
			result.codeVerifier = payload.code_verifier as string;
		}
		if (payload?.state) {
			result.issuerState = payload.state as string;
		}
		if (payload?.authorization_context) {
			result.authorizationContext = payload.authorization_context as string;
		}

		// Credential offer (for storage and resumption after redirect)
		if (payload?.credential_offer) {
			result.credentialOffer = payload.credential_offer as OID4VCIFlowResult['credentialOffer'];
		}

		// Selected credential configuration ID fallback from credential offer
		if (!result.selectedCredentialConfigurationId && result.credentialOffer?.credential_configuration_ids?.length) {
			result.selectedCredentialConfigurationId = result.credentialOffer.credential_configuration_ids[0];
		}

		// Credential issuer identifier — from payload, credential_offer, or top-level (flow_complete)
		if (payload?.credential_issuer) {
			result.credentialIssuerIdentifier = payload.credential_issuer as string;
		} else if (response.credential_issuer) {
			result.credentialIssuerIdentifier = response.credential_issuer as string;
		} else if (result.credentialOffer?.credential_issuer) {
			result.credentialIssuerIdentifier = result.credentialOffer.credential_issuer;
		}

		// Pre-auth
		if (payload?.pre_authorized_code) {
			result.preAuthorizedCode = payload.pre_authorized_code as string;
		}
		if (payload?.tx_code) {
			result.txCode = payload.tx_code as OID4VCIFlowResult['txCode'];
		}

		// Credential
		if (response?.credential) {
			result.credential = response.credential as string;
		}
		if (response?.format) {
			result.format = response.format as string;
		}

		if (Array.isArray(response.credentials)) {
			result.credentials = this.#mapCredentials(response);
		}
		const credentialMetadata = legacyCredentialMetadataOf(response, result.credentials);
		if (credentialMetadata) {
			result.credentialMetadata = credentialMetadata;
		}
		if (Array.isArray(response.failures)) {
			result.failures = mapFailures(response.failures as Array<Record<string, unknown>>);
		}

		// Flow ID (needed for credential notification)
		const flowId = (response.flow_id as string) || (response.flowId as string);
		if (flowId) {
			result.flowId = flowId;
		}

		// Deferred
		if (response?.transactionId) {
			result.transactionId = response.transactionId as string;
		}

		return result;
	}

	#mapCredentials(response: ServerMessage): IssuedCredential[] {
		const entries = response.credentials as CompletionEntry[];
		// Shared metadata only fits when one configuration was issued.
		const shared = isSingleConfiguration(entries)
			? displayMetadataOnly(response.credential_metadata)
			: undefined;
		return entries.map((entry) => {
			const metadata = this.#metadataOf(entry, shared);
			return {
				format: entry.format as string | undefined,
				credential: entry.credential as string,
				vct: entry.vct as string | undefined,
				notificationId: entry.notification_id as string | undefined,
				credentialConfigurationId: entry.credential_configuration_id as string | undefined,
				...(metadata ? { credentialMetadata: metadata } : {}),
				...(entry[protectedOpening] && { [protectedOpening]: entry[protectedOpening] }),
			};
		});
	}

	#metadataOf(
		entry: CompletionEntry,
		shared: Record<string, unknown> | undefined,
	): Record<string, unknown> | undefined {
		if (this.#decryptedMetadata.has(entry)) {
			return this.#decryptedMetadata.get(entry);
		}
		// The engine is only trusted with display and claims.
		return displayMetadataOnly(entry.credential_metadata) ?? shared;
	}

	// ===== OID4VP Flow =====

	async startOID4VPFlow(params: OID4VPFlowParams): Promise<OID4VPFlowResult> {
		if (params.requestUriRef && params.clientId && !params.selectedCredentials) {
			// Phase 1: Start flow with authorization request
			const response = await this.send({
				type: 'flow_start',
				protocol: 'oid4vp',
				request_uri_ref: params.requestUriRef,
				client_id: params.clientId,
			});

			return this.mapOID4VPResponse(response);
		}

		if (params.selectedCredentials) {
			this.vpCredentialCache.clear();
			const flow = this.currentFlowId ? this.zkpReqFlows.get(this.currentFlowId) : undefined;
			// A missing proof selection must never turn a zkp_req into an mdoc disclosure.
			const valid = params.selectedCredentials.every(({ credentialQueryId, zkpReq }) => {
				if (!flow) return !zkpReq;
				const [query, duplicate] = flow.queries.filter(q => q?.id === credentialQueryId);
				if (!query || duplicate || !flow.request?.clientId) return false;
				if (query.format !== ZKP_REQ_FORMAT) return !zkpReq;
				return zkpReq?.clientId === flow.request.clientId &&
					JSON.stringify(zkpReq.query) === JSON.stringify(query) &&
					JSON.stringify(zkpReq.clientMetadata) === JSON.stringify(flow.request.clientMetadata ?? null);
			});
			if (!valid) {
				return { success: false, error: { code: ZKP_REQ_REFUSED, message: 'Selection does not match the verified zkp_req request' } };
			}
			// Cache locally for sign handler, per use of a credential in a query: the
			// same credential can answer several queries, each with its own claims.
			for (const c of params.selectedCredentials) {
				this.vpCredentialCache.set(vpCacheKey(c.walletCredentialRef, c.credentialQueryId), {
					credentialRaw: c.credentialRaw,
					disclosedClaims: c.zkpReq ? [] : c.disclosedClaims ?? [],
					// The presenter's inputs ride the cache, not the wire: the
					// backend is told which credential answered which query,
					// never the seed or the handover the proof was bound to.
					...(c.zkpReq ? { zkpReq: c.zkpReq } : {}),
					...(c.zkpSeed ? { zkpSeed: c.zkpSeed } : {}),
				});
			}

			const response = await this.send({
				type: 'flow_action',
				action: 'consent',
				payload: {
					selected_credentials: params.selectedCredentials.map(c => ({
						credential_id: c.walletCredentialRef,
						credential_query_id: c.credentialQueryId,
						// The engine and other wallet SDKs speak "."-joined claim paths.
						disclosed_claims: c.zkpReq ? [] : (c.disclosedClaims ?? []).map(path => path.join('.')),
					})),
				},
			});
			return this.mapOID4VPResponse(response);
		}

		throw new Error('Invalid OID4VP flow params: no valid entry point or continuation');
	}

	/**
	 * Tell the engine that local DCQL matching came up empty, as a
	 * `credentials_matched` flow action with no matches.
	 */
	async reportNoMatchingCredentials(
		timeoutMs: number = NO_MATCH_RESPONSE_TIMEOUT_MS,
	): Promise<OID4VPFlowResult | null> {
		if (!this.isConnected()) {
			logger.warn('Cannot report no matching credentials: WebSocket not connected');
			return null;
		}

		// The engine cancels a connection's flows when it drops, so there is nothing to notify.
		if (!this.currentFlowId) {
			logger.warn('Cannot report no matching credentials: no active flow');
			return null;
		}

		try {
			const response = await this.send({
				type: 'flow_action',
				flow_id: this.currentFlowId,
				action: 'credentials_matched',
				// No no_match_reason: it would tell the backend what the user holds.
				payload: { matches: [] },
			}, timeoutMs);

			return this.mapOID4VPResponse(response);
		} catch (err) {
			logger.warn('No engine answer to credentials_matched:', err instanceof Error ? err.message : err);
			return null;
		}
	}

	private mapOID4VPResponse(response: ServerMessage): OID4VPFlowResult {
		if (response.type === 'error' || response.type === 'flow_error') {
			const error = response.error as {
				code?: string;
				message?: string;
				details?: Record<string, unknown>;
			} | undefined;

			return {
				success: false,
				error: {
					code: error?.code ?? 'UNKNOWN_ERROR',
					message: error?.message ?? 'Unknown error',
					...(error?.details ? { details: error.details } : {}),
				},
			};
		}

		const result: OID4VPFlowResult = {
			success: true,
		};

		const payload = response.payload as Record<string, unknown> | undefined;

		// Credential selection phase (from credential_selection progress)
		if (payload?.dcql_query) {
			result.dcqlQuery = payload.dcql_query as DcqlQuery.Input;
		}
		if (payload?.verifier) {
			result.verifierInfo = mapVerifierInfo(payload.verifier as Record<string, unknown>);
		}
		if (payload?.verified_request) {
			result.verifiedRequest = mapVerifiedRequest(payload.verified_request);
		}

		// Fail-safe: whatever message resolved the flow, a zkp_req request that does not meet the
		// wallet's policy never comes back as a usable result.
		if (requestsZkpReq(payload?.dcql_query)) {
			if (response.transaction_data || payload.transaction_data) {
				return { success: false, error: { code: ZKP_REQ_REFUSED, message: 'Proofs with transaction data are unsupported' } };
			}
			const refusal = zkpReqRefusal(result.verifiedRequest, 'not-yet-known');
			if (refusal) {
				return { success: false, error: { code: ZKP_REQ_REFUSED, message: refusal } };
			}
		}

		// Extract purpose from DCQL credential_sets
		const credentialSets = (payload?.dcql_query as any)?.credential_sets;
		if (credentialSets?.[0]?.purpose && result.verifierInfo) {
			result.verifierInfo.purpose = credentialSets[0].purpose;
		}

		// Presentation definition phase
		if (response.presentation_definition) {
			result.presentationDefinition = response.presentation_definition as OID4VPFlowResult['presentationDefinition'];
		}
		if (response.conformant_credentials) {
			// Convert from object to Map if needed
			const creds = response.conformant_credentials;
			if (creds instanceof Map) {
				result.conformantCredentials = creds;
			} else if (typeof creds === 'object') {
				result.conformantCredentials = new Map(Object.entries(creds));
			}
		}
		if (response.transaction_data) {
			result.transactionData = response.transaction_data as OID4VPFlowResult['transactionData'];
		}

		// Submission result
		if (response.redirect_uri) {
			result.redirectUri = response.redirect_uri as string;
		}
		if (response.response_data) {
			result.responseData = response.response_data;
		}

		return result;
	}

	// ===== Generic Request =====

	async request<T>(flowRequest: OIDFlowRequest): Promise<OIDFlowResponse<T>> {
		try {
			const response = await this.send({
				type: 'generic.request',
				flowType: flowRequest.type,
				action: flowRequest.action,
				payload: flowRequest.payload,
			});

			if (response.type === 'error' || response.type === 'flow_error') {
				return {
					success: false,
					error: {
						code: (response.error as { code?: string })?.code ?? 'UNKNOWN_ERROR',
						message: (response.error as { message?: string })?.message ?? 'Unknown error',
					},
				};
			}

			return {
				success: true,
				data: response.data as T,
			};
		} catch (error) {
			return {
				success: false,
				error: {
					code: 'WEBSOCKET_ERROR',
					message: error instanceof Error ? error.message : 'Unknown error',
				},
			};
		}
	}

	// ===== Event Subscriptions =====

	onProgress(callback: (event: OIDFlowProgressEvent) => void): () => void {
		this.progressCallbacks.add(callback);
		return () => this.progressCallbacks.delete(callback);
	}

	onError(callback: (error: Error) => void): () => void {
		this.errorCallbacks.add(callback);
		return () => this.errorCallbacks.delete(callback);
	}

	/**
	 * Register a handler for sign requests from the server.
	 * When the server needs a signature (proof or VP), it sends a sign_request.
	 * The handler should generate the signature and return it.
	 */
	onSignRequest(handler: SignRequestHandler): () => void {
		this.signHandlers.add(handler);
		return () => this.signHandlers.delete(handler);
	}

	/**
	 * Register a handler for credential match requests initiated by the server.
	 * The server sends a match_request containing a presentation definition;
	 * the handler evaluates it against local credentials and returns matching IDs/formats.
	 */
	onMatchRequest(handler: MatchRequestHandler): () => void {
		this.matchHandlers.add(handler);
		return () => this.matchHandlers.delete(handler);
	}

	// ===== Internal Methods =====

	private async handleMessage(message: ServerMessage): Promise<void> {
		// Support both snake_case (backend) and camelCase (legacy)
		const flowId = (message.flow_id as string) || (message.flowId as string);
		const { type } = message;

		// Handle progress events separately
		if (type === 'progress' || type === 'flow_progress') {
			const released = this.#flowAborts.get(flowId)?.signal.aborted ?? false;
			const stage = (message.step as string) || (message.stage as string);
			const payload = message.payload as Record<string, unknown> | undefined;

			// trust integration
			if (
				(stage === 'evaluating_trust' || stage === 'evaluating_verifier_trust') &&
				payload?.trust_evaluation_required
			) {
				await this.handleTrustEvaluationStep(flowId, payload);
			}

			if (
				stage === 'authorization_required' &&
				(payload?.authorization_url || payload?.pre_authorized_code)
			) {
				// Only resolve if user action is needed (redirect or tx_code input)
				const pending = this.pending.get(flowId);
				if (pending) {
					clearTimeout(pending.timeout);
					this.pending.delete(flowId);
					pending.resolve(message);
				}
			}

			// No picker for the engine's user_selects policy yet: pick all.
			if (stage === 'awaiting_selection' && !released) {
				this.#selectAllCredentialConfigurations(flowId, payload?.available_credentials);
			}

			if (stage === 'credential_selection') {
				// A zkp_req request that does not meet the wallet's policy is refused before any selection
				// UI: the engine is told to decline (it answers the verifier access_denied), and the result
				// the caller gets is the refusal (mapOID4VPResponse applies the same policy).
				if (this.zkpReqRefusalOf(flowId, payload?.dcql_query, payload?.verified_request)) {
					this.declineFlow(flowId, 'zkp_req_policy');
					// The refused flow leaves the active context: the engine's answer to the decline must
					// not meet a flow started in the meantime.
					this.forgetFlow(flowId);
				}

				// Resolve pending request to trigger credential selection UI
				const pending = this.pending.get(flowId);
				if (pending) {
					clearTimeout(pending.timeout);
					this.pending.delete(flowId);
					pending.resolve(message);
				}
			}

			if (!released) {
				this.emitProgress({
					flowId,
					stage,
					progress: message.progress as number | undefined,
					message: message.message as string | undefined,
					payload: message.payload,
				});
			}
			return;
		}

		// Handle sign requests from server
		if (type === 'sign_request') {
			this.handleSignRequest(message);
			return;
		}

		// Handle match requests from server (privacy-preserving credential matching)
		if (type === 'match_request' || type === 'match_credentials') {
			this.handleMatchRequest(message);
			return;
		}

		if (type === 'error' && !flowId && message.code === 'AUTH_FAILED') {
			this.authFailed = true;
			this.emitError(new OIDFlowError({
				code: message.code as string,
				message: (message.message as string) ?? 'Authentication failed',
			}));
			return;
		}

		// Arrives after flow_complete, so there is no pending request to resolve.
		if (type === 'notification_ack') {
			logger.debug('Credential notification ack:', message.status, message.error);
			return;
		}

		// The engine only saw ciphertext: fill in what this wallet decrypted.
		let resolved = message;
		if (type === 'flow_complete') {
			resolved = this.#completeIssuance(message, flowId);
		}
		if (type === 'flow_complete' || type === 'flow_error' || type === 'error') {
			this.responseKeys.drop(flowId);
			this.#endFlow(flowId);
			this.zkpReqFlows.delete(flowId);
			if (this.currentFlowId === flowId) {
				// The flow the wallet considers active is over, whether or not a request is waiting on it.
				this.currentFlowId = null;
				this.vpCredentialCache.clear();
			}
		}

		// All other message types resolve a pending request
		const pending = this.pending.get(flowId);
		if (pending) {
			clearTimeout(pending.timeout);
			this.pending.delete(flowId);

			// Clear flow context on terminal messages
			if (type === 'flow_complete' || type === 'flow_error' || type === 'error') {
				this.currentFlowId = null;
				this.vpCredentialCache.clear();
			}

			// Resolve all non-progress, non-sign_request messages (including error/flow_error)
			// so higher-level callers can uniformly map them into success/error results.
			pending.resolve(resolved);
		} else {
			logger.warn('Received message for unknown flowId:', flowId);
		}
	}

	/**
	 * Configurations are matched one by one, so one that can't be
	 * matched is reported in `failures` and the rest are still kept.
	 */
	#completeIssuance(message: ServerMessage, flowId: string): ServerMessage {
		const flowEncrypted = message.credential_response_encrypted === true;
		if (!Array.isArray(message.credentials)) {
			return flowEncrypted ? decryptionFailedMessage(flowId) : message;
		}

		const entries = message.credentials as CompletionEntry[];
		const isEncrypted = encryptionFlagOf(message, entries);
		const groups = groupByConfiguration(entries);

		const anyEncrypted = flowEncrypted || entries.some(isEncrypted);
		const anyOffered = [...groups.keys()].some((id) =>
			this.responseKeys.offered(flowId, id),
		);
		if (!anyEncrypted && !anyOffered) {
			return message;
		}

		const credentials: CompletionEntry[] = [];
		const refused: ConfigurationRefusal[] = [];
		for (const [id, group] of groups) {
			const refusal = this.#refusalOf(flowId, id, group, isEncrypted);
			const decrypted = this.responseKeys.response(flowId, id);
			if (refusal) {
				refused.push(refusal);
			} else if (!group.some(isEncrypted)) {
				credentials.push(...group);
			} else if (decrypted) {
				credentials.push(...this.#fillDecrypted(group, decrypted));
			}
		}

		return completedMessage(message, flowId, credentials, refused);
	}

	/**
	 * A configuration offered a key must answer encrypted, and every
	 * result must match its decrypted response.
	 */
	#refusalOf(
		flowId: string,
		credentialConfigurationId: string,
		group: CompletionEntry[],
		isEncrypted: (entry: CompletionEntry) => boolean,
	): ConfigurationRefusal | undefined {
		const encryptedCount = group.filter(isEncrypted).length;
		if (encryptedCount === 0) {
			if (!this.responseKeys.offered(flowId, credentialConfigurationId)) {
				return undefined;
			}
			logger.warn(
				'Issuance completed in plaintext although response encryption was offered',
			);
			return {
				credential_configuration_id: credentialConfigurationId,
				code: 'CREDENTIAL_RESPONSE_NOT_ENCRYPTED',
				error:
					'The credential response was not encrypted although encryption was offered',
			};
		}

		const decrypted = this.responseKeys.response(
			flowId,
			credentialConfigurationId,
		);
		if (
			encryptedCount !== group.length ||
			!decrypted ||
			decrypted.credentials.length !== group.length
		) {
			logger.warn(
				'Encrypted issuance completed without matching decrypted credentials',
			);
			return {
				credential_configuration_id: credentialConfigurationId,
				code: 'CREDENTIAL_DECRYPTION_FAILED',
				error:
					'The issued credentials could not be matched to the decrypted response',
			};
		}

		return undefined;
	}

	#fillDecrypted(
		group: CompletionEntry[],
		decrypted: DecryptedCredentialResponse,
	): CompletionEntry[] {
		return group.map((entry, i) => {
			const { credential_metadata: _frameMetadata, ...rest } = entry;
			const completed: CompletionEntry = {
				...rest,
				credential: decrypted.credentials[i],
				...(decrypted[protectedOpening] && { [protectedOpening]: decrypted[protectedOpening][i] }),
				...(decrypted.notificationId
					? { notification_id: decrypted.notificationId }
					: {}),
			};
			this.#decryptedMetadata.set(completed, decrypted.credentialMetadata);
			return completed;
		});
	}

	/**
	 * Handle trust evaluation
	 */
	private async handleTrustEvaluationStep(flowId: string, payload: Record<string, unknown>): Promise<void> {
		const signal = this.#flowController(flowId).signal;
		const request = payload.request as {
			subject_id: string;
			subject_type: string;
			key_material?: { type: string; x5c?: string[]; jwk?: unknown };
			context?: Record<string, unknown>;
		} | undefined;

		if (!request?.subject_id) {
			logger.error('[WS Transport] Trust evaluation request missing subject_id');
			this.ws?.send(JSON.stringify({
				type: 'flow_action',
				flow_id: flowId,
				action: 'trust_result',
				timestamp: new Date().toISOString(),
				payload: { trusted: false, reason: 'Missing subject_id' },
			}));
			return;
		}

		try {
			let result: { trusted: boolean; status?: TrustStatusEnum; metadata?: Record<string, unknown> } | null = null;

			switch (request.subject_type) {
				case 'credential_issuer':
					result = await this.trustEvaluators.evaluateIssuerTrust({
						issuerId: request.subject_id,
						keyMaterial: request.key_material ? {
							type: request.key_material.type as 'jwk' | 'x5c',
							key: request.key_material.x5c ?? request.key_material.jwk,
						} : undefined,
						context: request.context,
					});
					break;
				case 'credential_verifier':
					const scheme = (request.context?.client_id_scheme as string) || 'x509_san_dns';
					const clientId = request.subject_id;

					let identifier = clientId;
					if (scheme === 'x509_san_dns' && clientId.startsWith('x509_san_dns:')) {
						identifier = clientId.slice('x509_san_dns:'.length);
					}

					result = await this.trustEvaluators.evaluateVerifierTrust({
						clientIdScheme: {
							scheme: scheme as 'x509_san_dns' | 'did' | 'https' | 'pre-registered',
							clientId,
							identifier,
						},
						keyMaterial: request.key_material
							? {
								type: request.key_material.type as 'jwk' | 'x5c' | 'kid',
								key: request.key_material.x5c ?? request.key_material.jwk
							}
							: {
								type: 'kid' as const,
								key: ''
							},
						responseUri: request.context?.response_uri as string | undefined,
					});
					break;
				default:
					throw new Error(`Unknown subject_type for trust evaluation: ${request.subject_type}`);
			}

			this.sendTrustResult(flowId, signal, {
				trusted: result?.trusted ?? false,
				framework: result?.metadata?.framework as string | undefined,
				reason: result?.metadata?.reason as string | undefined,
			});
		} catch (error) {
			logger.error('[WS Transport] Trust evaluation failed:', error);
			this.sendTrustResult(flowId, signal, { trusted: false, reason: error instanceof Error ? error.message : 'Unknown error' });
		}
	}

	private sendTrustResult(
		flowId: string,
		signal: AbortSignal,
		result: { trusted: boolean; framework?: string; reason?: string },
	): void {
		if (signal.aborted) {
			result = { trusted: false, reason: RELEASED_FLOW_ERROR };
		}
		this.ws?.send(JSON.stringify({
			type: 'flow_action',
			flow_id: flowId,
			action: 'trust_result',
			timestamp: new Date().toISOString(),
			payload: result,
		}));
	}

	/**
	 * Handle a sign request from the server
	 */
	private async handleSignRequest(message: ServerMessage): Promise<void> {
		const flowId = (message.flow_id as string) || (message.flowId as string) || '';
		const rawParams = (message.params as Record<string, unknown>) || {};

		const request: SignRequest = {
			flowId,
			messageId: (message.message_id as string) || (message.messageId as string) || '',
			action: message.action as SignRequest['action'],
			params: {
				audience: rawParams.audience as string | undefined,
				issuer: rawParams.issuer as string | undefined,
				nonce: rawParams.nonce as string | undefined,
				proofType: rawParams.proof_type as string | undefined,
				proofTypesSupported: rawParams.proof_types_supported as SignRequest['params']['proofTypesSupported'],
				count: rawParams.count as number | undefined,
				responseUri: rawParams.response_uri as string | undefined,
				verifierJwkThumbprint: rawParams.verifier_jwk_thumbprint as string | undefined,
				htm: rawParams.htm as string | undefined,
				htu: rawParams.htu as string | undefined,
				dpopNonce: rawParams.dpop_nonce as string | undefined,
				attestationChallenge: rawParams.attestation_challenge as string | undefined,
				ath: rawParams.ath as string | undefined,
				keyId: rawParams.key_id as string | undefined,
				credentialResponseEncryption: rawParams.credential_response_encryption as SignRequest['params']['credentialResponseEncryption'],
				jwe: rawParams.jwe as string | undefined,
				deferred: rawParams.deferred as boolean | undefined,
				credentialConfigurationId: rawParams.credential_configuration_id as string | undefined,
				responseEncryption: rawParams.response_encryption as SignRequest['params']['responseEncryption'],
				state: rawParams.state as string | undefined,
				verifiedRequest: mapVerifiedRequest(rawParams.verified_request),
				credentialsToInclude: (
					rawParams.credentials_to_include as Array<{
						credential_id: string;
						credential_query_id?: string;
						disclosed_claims?: string[];
					}> | undefined
				)?.map(c => {
					const cached = this.vpCredentialCache.get(vpCacheKey(c.credential_id, c.credential_query_id));
					const echoed = new Set(c.disclosed_claims ?? []);
					return {
						credentialId: c.credential_id,
						credentialQueryId: c.credential_query_id,
						// The engine's "."-joined paths lose dots in claim names and null
						// wildcards, so keep the consented paths, narrowed to what the engine sent.
						disclosedClaims: cached?.disclosedClaims.filter(path => echoed.has(path.join('.'))),
						credentialRaw: cached?.credentialRaw,
						// A zkp_req query discloses nothing, so the engine echoes no
						// claims for it; what the signer needs is the presenter's
						// inputs, which the consent cached.
						...(cached?.zkpReq ? { zkpReq: cached.zkpReq } : {}),
						...(cached?.zkpSeed ? { zkpSeed: cached.zkpSeed } : {}),
					};
				}),
			},
		};

		const signal = this.#flowController(request.flowId).signal;

		// A flow the wallet released locally gets no key, no signature and no decryption.
		if (signal.aborted) {
			this.sendSignResponse(request.flowId, request.messageId, signal, {}, RELEASED_FLOW_ERROR);
			return;
		}

		// A zkp_req presentation is refused unless the request is signed and the response is encrypted;
		// the refusal path (SIGN_REFUSED) ends the sign request at once instead of leaving it to time out.
		const proofFlow = this.zkpReqFlows.get(request.flowId);
		const included = request.params.credentialsToInclude ?? [];
		if (request.action === 'sign_presentation' && (proofFlow || included.some(c => c.zkpReq))) {
			const { verifiedRequest, responseEncryption, responseUri } = request.params;
			const approved = [...this.vpCredentialCache.keys()];
			// The engine echoes verified_request verbatim and the selected slots in consent order.
			const sameConsent = !rawParams.transaction_data && this.currentFlowId === request.flowId && !!proofFlow?.request?.clientId &&
				JSON.stringify(verifiedRequest) === JSON.stringify(proofFlow.request) &&
				!!responseUri && responseUri === proofFlow.request.responseUri &&
				approved.length > 0 && approved.length === included.length &&
				included.every((c, i) => approved[i] === vpCacheKey(c.credentialId, c.credentialQueryId));
			const refusal = zkpReqRefusal(verifiedRequest, responseEncryption?.jwk ? 'present' : 'absent') ??
				(!sameConsent ? 'The zkp_req sign request does not match wallet consent' : null);
			if (refusal) {
				logger.warn('Refusing a zkp_req sign request that does not meet the wallet policy');
				this.sendSignResponse(request.flowId, request.messageId, signal, {}, refusal, 'SIGN_REFUSED');
				return;
			}
			// An approved proof may be attempted only once, including when proving fails.
			this.vpCredentialCache.clear();
		}

		// The issuer's response is decrypted here, with the key this wallet
		// generated for the flow; no sign handler ever sees it.
		if (request.action === 'decrypt_credential_response') {
			await this.handleDecryptCredentialResponse(request, signal);
			return;
		}

		// A fresh response-encryption key per generate_proof request: a c_nonce
		// retry sends another request and so gets another key.
		let responseKey: GeneratedResponseKey | undefined;
		if (request.action === 'generate_proof' && request.params.credentialResponseEncryption) {
			try {
				responseKey = await this.responseKeys.generate(
					request.flowId,
					request.params.credentialResponseEncryption,
					request.params.credentialConfigurationId,
				);
			} catch (err) {
				this.sendSignResponse(request.flowId, request.messageId, signal, {}, err instanceof Error ? err.message : 'Response encryption failed');
				return;
			}
		}

		// The mdoc session transcript binds to the verifier's encryption key, so for
		// direct_post.jwt its thumbprint comes from the very key the response is
		// encrypted to (response_encryption.jwk), never from the engine's own value.
		if (request.action === 'sign_presentation' && request.params.responseEncryption?.jwk) {
			try {
				request.params.verifierJwkThumbprint = await verifierJwkThumbprint(request.params.responseEncryption.jwk);
				const jwks = proofFlow?.request?.clientMetadata?.jwks as { keys?: JWK[] } | undefined;
				if (jwks) {
					const keys = Array.isArray(jwks.keys) ? jwks.keys.filter(key => !key.use || key.use === 'enc') : [];
					const fingerprints = await Promise.all(keys.map(verifierJwkThumbprint));
					if (!fingerprints.includes(request.params.verifierJwkThumbprint)) {
						this.sendSignResponse(request.flowId, request.messageId, signal, {}, 'The response key differs from the verified request', 'SIGN_REFUSED');
						return;
					}
				}
			} catch {
				this.sendSignResponse(
					request.flowId,
					request.messageId,
					signal,
					{},
					'The verifier response encryption key is unusable',
				);
				return;
			}
		}

		// Refuse before anything is signed: a known direct_post.jwt request with no
		// encryption parameters has no safe answer (a vp_token would reach the
		// engine in clear).
		if (isDirectPostJwtWithoutEncryption(request)) {
			this.sendSignResponse(
				request.flowId,
				request.messageId,
				signal,
				{},
				'The direct_post.jwt request carries no response encryption parameters',
			);
			return;
		}

		// With no proof types the request is key-only: the issuer wants response
		// encryption but this configuration needs no proofs, so answer the key and
		// nothing else (no sign handler is involved).
		if (
			request.action === 'generate_proof' &&
			request.params.credentialResponseEncryption &&
			!hasProofTypes(request.params.proofTypesSupported)
		) {
			this.sendSignResponse(
				request.flowId,
				request.messageId,
				signal,
				responseKey ? { credentialResponseEncryptionJwk: responseKey.jwk } : {},
			);
			return;
		}

		if (this.signHandlers.size === 0) {
			logger.error('No sign handlers registered, cannot respond to sign request');
			if (responseKey) {
				// The refused request must not keep the key it generated.
				this.responseKeys.dropGeneration(request.flowId, responseKey.generation);
			}
			this.sendSignResponse(request.flowId, request.messageId, signal, {}, 'No sign handler available');
			return;
		}

		// Call all handlers until one succeeds
		let lastError: Error | null = null;
		let handled: SignResponse | undefined;
		for (const handler of this.signHandlers) {
			try {
				handled = await handler(request as SignHandlerRequest);
				break;
			} catch (err) {
				lastError = err instanceof Error ? err : new Error(String(err));
				logger.warn('Sign handler failed:', lastError.message);
			}
		}

		if (!handled) {
			if (responseKey) {
				// Only this request's own key: a newer request may have replaced it meanwhile.
				this.responseKeys.dropGeneration(request.flowId, responseKey.generation);
			}
			// All handlers failed
			this.sendSignResponse(
				request.flowId,
				request.messageId,
				signal,
				{},
				lastError?.message || 'Sign operation failed'
			);
			return;
		}

		try {
			const response = await this.finalizeSignResponse(request, handled, responseKey?.jwk);
			if (responseKey && !this.responseKeys.owns(request.flowId, responseKey.generation)) {
				// A newer request replaced this one's key (or the flow ended) while the handler ran: its
				// private key is gone, so advertising the public half would invite a response nobody can
				// decrypt. Nothing is dropped here: the key now held belongs to the newer request.
				logger.warn('Refusing to advertise a response-encryption key that was superseded');
				this.sendSignResponse(
					request.flowId,
					request.messageId,
					signal,
					{},
					signal.aborted ? RELEASED_FLOW_ERROR : SUPERSEDED_KEY_ERROR,
				);
				return;
			}
			this.sendSignResponse(request.flowId, request.messageId, signal, response);
		} catch (err) {
			if (responseKey) {
				this.responseKeys.dropGeneration(request.flowId, responseKey.generation);
			}
			const reason = err instanceof ClientHeldEncryptionError ? err.message : 'Response encryption failed';
			logger.warn('Client-held encryption failed:', reason);
			this.sendSignResponse(request.flowId, request.messageId, signal, {}, reason);
		}
	}

	/**
	 * Add what the engine must not produce itself to a handler's sign response:
	 * the public half of the response-encryption key (generate_proof), or the
	 * JARM JWE in place of the vp_token (sign_presentation, direct_post.jwt).
	 */
	private async finalizeSignResponse(
		request: SignRequest,
		response: SignResponse,
		responseKeyJwk: JWK | undefined,
	): Promise<SignResponse> {
		if (request.action === 'generate_proof' && responseKeyJwk) {
			return { ...response, credentialResponseEncryptionJwk: responseKeyJwk };
		}

		if (request.action === 'sign_presentation' && request.params.responseEncryption) {
			// The engine posts only the ciphertext, so the vp_token must not travel
			// next to it: the response carries nothing but the JWE.
			if (!response.vpToken) {
				throw new ClientHeldEncryptionError('The presentation produced no vp_token');
			}
			const responseJwe = await buildJarmResponse({
				vpToken: response.vpToken,
				audience: request.params.verifiedRequest?.clientId ?? '',
				state: request.params.state,
				encryption: request.params.responseEncryption,
			});
			return { responseJwe };
		}

		return response;
	}

	/**
	 * Answer a `decrypt_credential_response` request: decrypt, keep the
	 * credentials and response-level metadata locally, and tell the engine only
	 * what it needs to poll a deferred credential.
	 */
	private async handleDecryptCredentialResponse(request: SignRequest, signal: AbortSignal): Promise<void> {
		const { jwe } = request.params;
		if (typeof jwe !== 'string' || jwe === '') {
			this.sendSignResponse(request.flowId, request.messageId, signal, {}, 'Missing jwe');
			return;
		}
		try {
			const control = await this.responseKeys.decrypt(request.flowId, jwe, request.params.credentialConfigurationId);
			this.sendSignResponse(request.flowId, request.messageId, signal, control);
		} catch (err) {
			// A flow released while decrypting reports the release.
			if (signal.aborted) {
				this.sendSignResponse(
					request.flowId,
					request.messageId,
					signal,
					{},
					RELEASED_FLOW_ERROR,
				);
				return;
			}
			const reason = err instanceof ClientHeldEncryptionError ? err.message : 'Could not decrypt the credential response';
			logger.warn('Credential response decryption failed:', reason);
			this.sendSignResponse(request.flowId, request.messageId, signal, {}, reason);
		}
	}

	/**
	 * Send a sign response back to the server
	 */
	private sendSignResponse(
		flowId: string,
		messageId: string,
		signal: AbortSignal,
		response: SignResponse,
		error?: string,
		errorCode?: string,
	): void {
		if (!this.isConnected()) {
			logger.error('Cannot send sign response: WebSocket not connected');
			return;
		}

		// An operation still pending when the flow was released never answers success.
		if (!error && signal.aborted) {
			response = {};
			error = RELEASED_FLOW_ERROR;
		}

		const msg: Record<string, unknown> = {
			type: 'sign_response',
			flow_id: flowId,
			message_id: messageId,
			timestamp: new Date().toISOString(),
		};

		if (error) {
			msg.error = error;
			// A refusal (SIGN_REFUSED) ends the engine's sign request at once; without the code the
			// engine still fails the flow on `error`.
			if (errorCode) msg.error_code = errorCode;
		} else {
			if (response.proofJwt) msg.proof_jwt = response.proofJwt;
			if (response.proofs) msg.proofs = response.proofs;
			if (response.vpToken) msg.vp_token = response.vpToken;
			if (response.clientAttestation) msg.client_attestation = response.clientAttestation;
			if (response.clientAttestationPoP) msg.client_attestation_pop = response.clientAttestationPoP;
			if (response.dpopKeyId) msg.dpop_key_id = response.dpopKeyId;
			if (response.dpopProof) msg.dpop_proof = response.dpopProof;
			if (response.credentialResponseEncryptionJwk) msg.credential_response_encryption_jwk = response.credentialResponseEncryptionJwk;
			if (response.credentialCount !== undefined) msg.credential_count = response.credentialCount;
			if (response.transactionId) msg.transaction_id = response.transactionId;
			if (response.interval !== undefined) msg.interval = response.interval;
			if (response.responseJwe) msg.response_jwe = response.responseJwe;
		}

		try {
			this.ws!.send(JSON.stringify(msg));
		} catch (err) {
			logger.error('Failed to send sign response:', err);
		}
	}

	/**
	 * Handle an incoming match_request from the server.
	 * The server initiates client-side credential matching by sending a
	 * presentation definition; the client evaluates it locally and responds
	 * with the matching credential IDs/formats — credentials never leave the device.
	 */
	private async handleMatchRequest(message: ServerMessage): Promise<void> {
		const flowId = (message.flow_id as string) || (message.flowId as string) || '';
		const messageId = (message.message_id as string) || (message.messageId as string) || '';
		const dcqlQuery = message.dcql_query as DcqlQuery.Input | undefined;
		const signal = this.#flowController(flowId).signal;

		if (!dcqlQuery || typeof dcqlQuery !== 'object') {
			logger.error('Malformed match request: missing required dcql_query');
			this.sendMatchResponse(flowId, messageId, signal, { matches: [] }, 'Missing required dcql_query');
			return;
		}

		// A flow the wallet released or refused gets no matching.
		if (signal.aborted) {
			this.sendMatchResponse(flowId, messageId, signal, { matches: [] }, RELEASED_FLOW_ERROR);
			return;
		}

		// The wallet's zkp_req policy applies before anything is matched.
		const refusal = this.zkpReqRefusalOf(flowId, dcqlQuery, message.verified_request);
		if (refusal) {
			logger.warn('Refusing a zkp_req match request that does not meet the wallet policy');
			this.sendMatchResponse(flowId, messageId, signal, { matches: [] }, refusal);
			return;
		}

		const request: MatchRequest = {
			flowId,
			messageId,
			dcqlQuery,
		};

		if (this.matchHandlers.size === 0) {
			logger.error('No match handlers registered, cannot respond to match request');
			this.sendMatchResponse(request.flowId, request.messageId, signal, { matches: [] }, 'No match handler available');
			return;
		}

		// Call all handlers until one succeeds
		let lastError: Error | null = null;
		for (const handler of this.matchHandlers) {
			try {
				const response = await handler(request);
				this.sendMatchResponse(request.flowId, request.messageId, signal, response);
				return;
			} catch (err) {
				lastError = err instanceof Error ? err : new Error(String(err));
				logger.warn('Match handler failed:', lastError.message);
			}
		}

		// All handlers failed
		this.sendMatchResponse(
			request.flowId,
			request.messageId,
			signal,
			{ matches: [] },
			lastError?.message || 'Credential matching failed'
		);
	}

	/**
	 * Send a match response back to the server
	 */
	private sendMatchResponse(
		flowId: string,
		messageId: string,
		signal: AbortSignal,
		response: MatchResponse,
		error?: string
	): void {
		if (!this.isConnected()) {
			logger.error('Cannot send match response: WebSocket not connected');
			return;
		}

		// A match still running when the flow was released never answers its matches.
		if (!error && signal.aborted) {
			response = { matches: [] };
			error = RELEASED_FLOW_ERROR;
		}

		const msg: Record<string, unknown> = {
			type: 'match_response',
			flow_id: flowId,
			message_id: messageId,
			timestamp: new Date().toISOString(),
		};

		if (error) {
			msg.error = error;
		} else {
			msg.matches = response.matches;
			if (response.no_match_reason) {
				msg.no_match_reason = response.no_match_reason;
			}
		}

		try {
			this.ws.send(JSON.stringify(msg));
		} catch (err) {
			logger.error('Failed to send match response:', err);
		}
	}

	private handleDisconnect(event: CloseEvent): void {
		logger.debug('WebSocket closed', {
			code: event.code,
			reason: event.reason,
			wasClean: event.wasClean,
			visibilityState: typeof document !== 'undefined' ? document.visibilityState : 'unknown',
			online: typeof navigator !== 'undefined' ? navigator.onLine : undefined,
			reconnectAttemptsUsed: this.reconnectAttempts,
			maxReconnectAttempts: this.maxReconnectAttempts,
		});

		// Reject all pending requests
		Array.from(this.pending.entries()).forEach(([id, pending]) => {
			clearTimeout(pending.timeout);
			pending.reject(new Error('WebSocket disconnected'));
		});
		this.pending.clear();

		// Reset connection state
		this.ws = null;
		this.connectionPromise = null;
		this.currentFlowId = null;
		this.vpCredentialCache.clear();
		this.responseKeys.clear();
		this.#abortAllFlows();
		this.zkpReqFlows.clear();

		// Don't reconnect if it was a clean close
		if (event.code === 1000) {
			return;
		}

		if (this.authFailed) {
			logger.warn('WebSocket closed after auth failure; not reconnecting');
			return;
		}

		// Mobile WebViews may suspend networking while app is backgrounded during
		// external OAuth redirects. Avoid consuming reconnect attempts until the app
		// is visible again; foreground logic will trigger reconnect.
		if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
			logger.debug('WebSocket disconnected while app not visible; deferring reconnect attempts');
			// TODO: Notify subscribers of the disconnect (e.g. via a dedicated onDisconnect
			// callback) so that consumer state (isConnected in OIDFlowTransportContext) stays
			// accurate while the app is backgrounded. Currently the stale window only exists
			// while the UI is not visible, and the foreground reconnect handler corrects it.
			return;
		}

		// Attempt reconnect with exponential backoff
		if (this.reconnectAttempts < this.maxReconnectAttempts) {
			const delay = this.reconnectDelay * Math.pow(2, this.reconnectAttempts);
			this.reconnectAttempts++;

			logger.debug('WebSocket reconnect scheduled', {
				delayMs: delay,
				attempt: this.reconnectAttempts,
				maxReconnectAttempts: this.maxReconnectAttempts,
				online: typeof navigator !== 'undefined' ? navigator.onLine : undefined,
				visibilityState: typeof document !== 'undefined' ? document.visibilityState : 'unknown',
			});

			setTimeout(() => {
				this.connect().catch((error) => {
					logger.error('WebSocket reconnect failed:', error);
					this.emitError(new Error('WebSocket reconnection failed'));
				});
			}, delay);
		} else {
			logger.error('WebSocket reconnect budget exhausted', {
				reconnectAttemptsUsed: this.reconnectAttempts,
				maxReconnectAttempts: this.maxReconnectAttempts,
				online: typeof navigator !== 'undefined' ? navigator.onLine : undefined,
				visibilityState: typeof document !== 'undefined' ? document.visibilityState : 'unknown',
			});
			this.emitError(new Error('WebSocket connection lost after max reconnect attempts'));
		}
	}

	private send(message: Record<string, unknown>, timeoutMs: number = this.requestTimeout): Promise<ServerMessage> {
		return new Promise((resolve, reject) => {
			if (!this.isConnected()) {
				reject(new Error('WebSocket not connected'));
				return;
			}

			const flowId = (message.flow_id as string)
				|| this.currentFlowId
				|| crypto.randomUUID();
			const fullMessage = { ...message, flow_id: flowId };

			if (message.type === 'flow_start') {
				this.currentFlowId = flowId;
			}

			// Set up timeout
			const timeout = setTimeout(() => {
				if (this.pending.has(flowId)) {
					this.pending.delete(flowId);
					reject(new Error('Request timeout'));
				}
			}, timeoutMs);

			// Store pending request
			this.pending.set(flowId, { resolve, reject, flowId, timeout });

			// Send message
			try {
				this.ws!.send(JSON.stringify(fullMessage));
			} catch (error) {
				clearTimeout(timeout);
				this.pending.delete(flowId);
				reject(error);
			}
		});
	}

	private emitProgress(event: OIDFlowProgressEvent): void {
		Array.from(this.progressCallbacks).forEach(callback => {
			try {
				callback(event);
			} catch (e) {
				logger.error('Error in progress callback:', e);
			}
		});
	}

	private emitError(error: Error): void {
		Array.from(this.errorCallbacks).forEach(callback => {
			try {
				callback(error);
			} catch (e) {
				logger.error('Error in error callback:', e);
			}
		});
	}

	/**
	 * Update the auth token (e.g., after token refresh)
	 */
	updateAuthToken(token: string, tenantId?: string): void {
		this.authToken = token;
		this.authFailed = false;   // new token → allow reconnecting again
		if (tenantId !== undefined) {
			this.tenantId = tenantId;
		}
	}

	/**
	 * Send a flow action to the server.
	 * Used for responding to server requests during a flow (e.g., credential matching).
	 */
	sendFlowAction(action: FlowAction): void {
		if (!this.isConnected()) {
			logger.error('Cannot send flow action: WebSocket not connected');
			return;
		}

		const msg = {
			type: 'flow_action',
			flow_id: action.flowId,
			action: action.action,
			payload: action.payload,
			timestamp: new Date().toISOString(),
		};

		try {
			this.ws!.send(JSON.stringify(msg));
			logger.debug('[WS Transport] Sent flow action:', action.action);
		} catch (err) {
			logger.error('Failed to send flow action:', err);
		}
	}

	/**
	 * Get the current connection state
	 */
	getConnectionState(): {
		connected: boolean;
		reconnectAttempts: number;
		pendingRequests: number;
	} {
		return {
			connected: this.isConnected(),
			reconnectAttempts: this.reconnectAttempts,
			pendingRequests: this.pending.size,
		};
	}
}

// =============================================================================
// Utility Functions
// =============================================================================

/**
 * Parse a logo value from the backend.
 * Handles both string URLs and object formats with a `uri` field.
 */
/** The members of a plain response's `credential_metadata` the wallet accepts from the engine. */
const PLAIN_RESPONSE_METADATA_MEMBERS = ['display', 'claims'] as const;

/**
 * Keep only `display` and `claims` of a plain response's `credential_metadata` (exact member
 * names). Anything else, notably an extension such as `org.siros.secret_seed`, is dropped
 * without being read, stored, merged or logged; a value that is not an object is ignored.
 */
function displayMetadataOnly(raw: unknown): Record<string, unknown> | undefined {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		return undefined;
	}
	const kept: Record<string, unknown> = {};
	for (const member of PLAIN_RESPONSE_METADATA_MEMBERS) {
		if (Object.prototype.hasOwnProperty.call(raw, member)) {
			kept[member] = (raw as Record<string, unknown>)[member];
		}
	}
	return Object.keys(kept).length > 0 ? kept : undefined;
}

/** A synthetic `flow_error` frame, for a completion the wallet itself refuses. */
function flowErrorMessage(flowId: string, code: string, message: string): ServerMessage {
	return { type: 'flow_error', flow_id: flowId, error: { code, message } };
}

function decryptionFailedMessage(flowId: string): ServerMessage {
	return flowErrorMessage(
		flowId,
		'CREDENTIAL_DECRYPTION_FAILED',
		'The issued credentials could not be matched to the decrypted response',
	);
}

/**
 * `''` for older engines that send no configuration id.
 */
function credentialConfigurationIdOf(entry: Record<string, unknown>): string {
	return typeof entry.credential_configuration_id === 'string'
		? entry.credential_configuration_id
		: '';
}
/**
 * Older engines only flag the whole completion as encrypted.
 */
function encryptionFlagOf(
	message: ServerMessage,
	entries: CompletionEntry[],
): (entry: CompletionEntry) => boolean {
	const flowEncrypted = message.credential_response_encrypted === true;
	const perResultFlags = entries.some(
		(entry) => entry.credential_response_encrypted === true,
	);
	return (entry) =>
		perResultFlags
			? entry.credential_response_encrypted === true
			: flowEncrypted;
}

function groupByConfiguration(
	entries: CompletionEntry[],
): Map<string, CompletionEntry[]> {
	const groups = new Map<string, CompletionEntry[]>();
	for (const entry of entries) {
		const id = credentialConfigurationIdOf(entry);
		groups.set(id, [...(groups.get(id) ?? []), entry]);
	}
	return groups;
}

/**
 * With nothing left the whole issuance failed; otherwise the refused
 * configurations join the engine's own `failures`.
 */
function completedMessage(
	message: ServerMessage,
	flowId: string,
	credentials: CompletionEntry[],
	refused: ConfigurationRefusal[],
): ServerMessage {
	if (credentials.length === 0) {
		const [first] = refused;
		return first
			? flowErrorMessage(flowId, first.code, first.error)
			: decryptionFailedMessage(flowId);
	}
	const {
		credential_metadata: _frameMetadata,
		failures: engineFailures,
		...rest
	} = message;
	const failures = [
		...(Array.isArray(engineFailures) ? engineFailures : []),
		...refused.map(({ credential_configuration_id, error }) => ({
			credential_configuration_id,
			error,
		})),
	];
	return { ...rest, credentials, ...(failures.length > 0 ? { failures } : {}) };
}

function isSingleConfiguration(entries: CompletionEntry[]): boolean {
	return new Set(entries.map(credentialConfigurationIdOf)).size <= 1;
}

/**
 * Kept for older callers; several configurations have no single one.
 */
function legacyCredentialMetadataOf(
	response: ServerMessage,
	credentials: IssuedCredential[] | undefined,
): Record<string, unknown> | undefined {
	if (!credentials) {
		return displayMetadataOnly(response.credential_metadata);
	}
	return isSingleConfiguration(response.credentials as CompletionEntry[])
		? credentials[0]?.credentialMetadata
		: undefined;
}

function mapFailures(
	raw: Array<Record<string, unknown>>,
): NonNullable<OID4VCIFlowResult['failures']> {
	return raw
		.filter((failure) => typeof failure.credential_configuration_id === 'string')
		.map((failure) => ({
			credentialConfigurationId: failure.credential_configuration_id as string,
			error: typeof failure.error === 'string' ? failure.error : 'Unknown error',
		}));
}

/** A presentation whose verified response mode is direct_post.jwt but that carries no response_encryption. */
function isDirectPostJwtWithoutEncryption(request: SignRequest): boolean {
	return (
		request.action === 'sign_presentation' &&
		request.params.verifiedRequest?.responseMode === 'direct_post.jwt' &&
		!request.params.responseEncryption
	);
}

/** Whether a generate_proof request names any proof type the wallet should produce. */
function hasProofTypes(proofTypesSupported: unknown): boolean {
	return !!proofTypesSupported && typeof proofTypesSupported === 'object' && Object.keys(proofTypesSupported).length > 0;
}

/**
 * Key for `vpCredentialCache`: one entry per use of a credential in a query.
 * JSON keeps the two ids apart whatever characters they contain.
 */
function vpCacheKey(credentialId: string, credentialQueryId: string | undefined): string {
	return JSON.stringify([credentialId, credentialQueryId ?? null]);
}

const SIGNATURE_VERIFICATIONS = ['verified', 'deferred', 'none'] as const;

/** The whole `verified_request` object; members the wallet does not understand are ignored. */
function mapVerifiedRequest(raw: unknown): OID4VPVerifiedRequest | undefined {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		return undefined;
	}
	const v = raw as Record<string, unknown>;
	const signatureVerification = SIGNATURE_VERIFICATIONS.find((value) => value === v.signature_verification);
	return {
		clientId: typeof v.client_id === 'string' ? v.client_id : undefined,
		clientIdScheme: typeof v.client_id_scheme === 'string' ? v.client_id_scheme : undefined,
		responseMode: typeof v.response_mode === 'string' ? v.response_mode : undefined,
		responseUri: typeof v.response_uri === 'string' ? v.response_uri : undefined,
		// A client that does not know the field reads it as not signed.
		signed: v.signed === true,
		signatureVerification,
		clientMetadata:
			v.client_metadata && typeof v.client_metadata === 'object' && !Array.isArray(v.client_metadata)
				? (v.client_metadata as Record<string, unknown>)
				: undefined,
	};
}

function parseLogo(logo: unknown): string | undefined {
	if (logo == null) return undefined;
	if (typeof logo === 'string') return logo;
	if (typeof logo === 'object' && logo !== null) {
		return (logo as Record<string, unknown>).uri as string | undefined;
	}
	return undefined;
}

/**
 * Map a raw verifier info object from the backend into the typed frontend
 * representation. Handles the backend's snake_case `trusted_status` field
 * as well as the legacy `trusted` boolean.
 */
function mapVerifierInfo(raw: Record<string, unknown>): OID4VPVerifierInfo {
	return {
		name: raw.name as string | undefined,
		purpose: raw.purpose as string | undefined,
		trustedStatus: parseTrustStatus(raw.trusted_status, raw.trusted),
		reason: raw.reason as string | undefined,
		metadata: raw.metadata as Record<string, unknown> | undefined,
		domain: raw.domain as string | undefined,
		logo: parseLogo(raw.logo),
		clientIdScheme: raw.client_id_scheme as string | undefined,
		trustFramework: raw.framework as string | undefined,
	};
}

/**
 * Parse a trust status value from the backend.
 *
 * Supports:
 * - New wire format: `trusted_status` string ("trusted"|"unknown"|"untrusted")
 * - Legacy wire format: `trusted` boolean → maps true→"trusted", false→"untrusted"
 * - Missing/null → "unknown"
 */
function parseTrustStatus(
	trustedStatus: unknown,
	legacyTrusted?: unknown,
): TrustStatus {
	// New format: string tri-state
	if (typeof trustedStatus === 'string') {
		if (trustedStatus === 'trusted' || trustedStatus === 'untrusted' || trustedStatus === 'unknown') {
			return trustedStatus;
		}
	}
	// Legacy format: boolean
	if (typeof legacyTrusted === 'boolean') {
		return legacyTrusted ? 'trusted' : 'untrusted';
	}
	return 'unknown';
}
