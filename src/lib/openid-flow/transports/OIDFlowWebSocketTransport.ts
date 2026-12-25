/** Issuance over the wallet engine's WebSocket connection. */
import { ClientHeldEncryptionKeys, carriesAuxiliaryData, carriesLegacySecretMember } from '../encryption';
import type {
	CredentialResponseEncryptionRequest,
	DecryptedCredentialResponse,
	GeneratedResponseKey,
} from '../encryption';
import type { JWK } from 'jose';
import type { IssuerTrustEvaluator } from '@/lib/services/TrustEvaluator';
import type { CredentialNotificationEvent, OID4VCIFlowParams, OID4VCIFlowResult } from '../types/OID4VCITypes';
import { logger } from '@/logger';
import { createDeferred } from '@/lib/utils/createDeferred';
import { ClientHeldEncryptionError, LEGACY_SECRET_MEMBER, OIDFlowError } from '../errors';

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
type CompletionEntry = Record<string, unknown>;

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
 * At most this many flows are tracked; the oldest is aborted and forgotten first.
 */
const MAX_TRACKED_FLOWS = 64;

const RELEASED_FLOW_ERROR = 'The flow was released locally';

const SUPERSEDED_KEY_ERROR = 'The response encryption key was superseded by a newer request';

/** The sign actions a registered sign handler serves (decrypt_credential_response is the transport's own). */
export type SignHandlerAction = 'generate_proof' | 'sign_client_auth';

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
	};
}

/**
 * Individual proof object for OID4VCI
 */
export type ProofObject =
	| { proof_type: 'jwt'; jwt: string }
	| { proof_type: 'cwt'; cwt: string }
	| { proof_type: 'attestation'; attestation: string };

/**
 * Sign response to send back to server
 */
export interface SignResponse {
	proofJwt?: string;       // single proof (legacy)
	proofs?: ProofObject[];  // batch proofs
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
}

/** A sign request as a registered handler sees it: never the transport-only decrypt action. */
export type SignHandlerRequest = SignRequest & { action: SignHandlerAction };

export type SignRequestHandler = (request: SignHandlerRequest) => Promise<SignResponse>;

export class OIDFlowWebSocketTransport {
	private ws: WebSocket | null = null;
	private currentFlowId: string | null = null;

	private pending = new Map<string, PendingRequest>();
	private errorCallbacks = new Set<(error: Error) => void>();
	private signHandlers = new Set<SignRequestHandler>();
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

	private disposed = false;
	private requestTimeout = 60000; // 60 seconds
	private opening?: ReturnType<typeof createDeferred<void>>;

	constructor(
		private readonly wsUrl: string,
		private readonly authToken: string,
		private readonly tenantId = 'default',
		private readonly evaluateIssuerTrust?: IssuerTrustEvaluator,
	) {}

	// ===== Connection Lifecycle =====

	async connect(): Promise<void> {
		if (this.disposed) throw new Error('WebSocket disconnected');
		if (this.opening) return this.opening.promise;
		if (this.isConnected()) return;

		const url = new URL(this.wsUrl);
		url.searchParams.set('tenant_id', this.tenantId);
		const socket = new WebSocket(url);
		this.ws = socket;
		const opening = createDeferred<void>();
		this.opening = opening;
		const timeout = setTimeout(() => {
			opening.reject(new Error('WebSocket connection timed out'));
			this.disconnect();
		}, 10_000);
		socket.onopen = () => {
			if (this.ws !== socket) return;
			try {
				socket.send(JSON.stringify({ type: 'handshake', app_token: this.authToken }));
				opening.resolve();
			} catch (error) {
				opening.reject(error);
				socket.close();
			}
		};
		socket.onerror = () => opening.reject(new Error('WebSocket connection failed'));
		socket.onmessage = async event => {
			if (this.ws !== socket) return;
			try {
				await this.handleMessage(JSON.parse(event.data));
			} catch {
				logger.error('Failed to process issuance message');
			}
		};
		socket.onclose = () => {
			if (this.ws === socket) this.handleDisconnect();
		};
		try {
			await opening.promise;
		} finally {
			clearTimeout(timeout);
			if (this.opening === opening) this.opening = undefined;
		}
	}

	disconnect(): void {
		this.disposed = true;
		const socket = this.ws;
		this.handleDisconnect();
		socket?.close(1000, 'Client disconnect');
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
		this.currentFlowId = null;
		this.responseKeys.drop(flowId);
		this.#flowController(flowId).abort();
		// Settle that flow's own pending request; nothing a newer flow holds is touched.
		const pending = this.pending.get(flowId);
		if (pending) {
			clearTimeout(pending.timeout);
			this.pending.delete(flowId);
			pending.reject(new Error(RELEASED_FLOW_ERROR));
		}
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

	isConnected(): boolean {
		return this.ws?.readyState === WebSocket.OPEN;
	}

	// ===== OID4VCI Flow =====

	async startOID4VCIFlow(params: OID4VCIFlowParams): Promise<OID4VCIFlowResult> {
		// Determine which phase of the flow we're in based on params

		if (params.renewal) {
			const response = await this.send({
				type: 'flow_start',
				protocol: 'oid4vci',
				refresh_token: params.renewal.refreshToken,
				credential_issuer: params.renewal.credentialIssuer,
				selected_credential_configuration_id: params.renewal.credentialConfigurationId,
				dpop_key_id: params.renewal.dpopKeyId,
				redirect_uri: params.redirectUri,
			});

			return this.mapOID4VCIResponse(response);
		}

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
			// A PIN can only answer the original, still-active offer.
			if (!this.currentFlowId) throw new Error('Issuance flow ended');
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

		if (carriesAuxiliaryData(response)) {
			return {
				success: false,
				error: { code: 'UNSUPPORTED_AUXILIARY_DATA', message: 'Unsupported credential auxiliary data' },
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
			const { input_mode, length, description } = payload.tx_code as { input_mode?: string; length?: number; description?: string };
			result.txCode = { inputMode: input_mode, length, description };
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

		// Renewal
		if (response.refresh_token) {
			result.refreshToken = response.refresh_token as string;
		}
		if (response.dpop_jwk) {
			result.dpopJwk = response.dpop_jwk as string;
		}
		if (response.dpop_key_id) {
			result.dpopKeyId = response.dpop_key_id as string;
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

	// ===== Event Subscriptions =====

	onError(callback: (error: Error) => void): () => void {
		this.errorCallbacks.add(callback);
		return () => this.errorCallbacks.delete(callback);
	}

	onSignRequest(handler: SignRequestHandler): () => void {
		this.signHandlers.add(handler);
		return () => this.signHandlers.delete(handler);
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

			if (stage === 'evaluating_trust' && payload?.trust_evaluation_required) {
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

			return;
		}

		// Handle sign requests from server
		if (type === 'sign_request') {
			this.handleSignRequest(message);
			return;
		}

		// The issuance socket never reads or matches the credential inventory.
		if (type === 'match_request' || type === 'match_credentials') {
			this.ws?.send(JSON.stringify({
				type: 'match_response', flow_id: flowId, message_id: message.message_id ?? message.messageId,
				error: 'Credential matching unsupported', timestamp: new Date().toISOString(),
			}));
			return;
		}

		if (type === 'error' && !flowId && message.code === 'AUTH_FAILED') {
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
			if (this.currentFlowId === flowId) {
				// The flow the wallet considers active is over, whether or not a request is waiting on it.
				this.currentFlowId = null;
			}
		}

		// All other message types resolve a pending request
		const pending = this.pending.get(flowId);
		if (pending) {
			clearTimeout(pending.timeout);
			this.pending.delete(flowId);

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
		// Refuse any relay-supplied opening before frame metadata is discarded.
		if (carriesAuxiliaryData(message)) return message;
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

		if (!request?.subject_id || request.subject_type !== 'credential_issuer') {
			return this.sendTrustResult(flowId, signal, { trusted: false, reason: 'Expected a credential issuer' });
		}

		try {
			const result = await this.evaluateIssuerTrust?.({
				issuerId: request.subject_id,
				keyMaterial: request.key_material ? {
					type: request.key_material.type as 'jwk' | 'x5c',
					key: request.key_material.x5c ?? request.key_material.jwk,
				} : undefined,
				context: request.context,
			});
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
		const messageId = (message.message_id as string) || (message.messageId as string) || '';
		const signal = this.#flowController(flowId).signal;
		if (signal.aborted) return this.sendSignResponse(flowId, messageId, signal, {}, RELEASED_FLOW_ERROR);
		const { action } = message;
		if (action !== 'generate_proof' && action !== 'sign_client_auth' && action !== 'decrypt_credential_response') {
			return this.sendSignResponse(flowId, messageId, signal, {}, 'Unsupported sign action', 'SIGN_REFUSED');
		}
		const rawParams = (message.params as Record<string, unknown>) || {};
		const request: SignRequest = {
			flowId,
			messageId,
			action,
			params: {
				audience: rawParams.audience as string | undefined,
				issuer: rawParams.issuer as string | undefined,
				nonce: rawParams.nonce as string | undefined,
				proofType: rawParams.proof_type as string | undefined,
				proofTypesSupported: rawParams.proof_types_supported as SignRequest['params']['proofTypesSupported'],
				count: rawParams.count as number | undefined,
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
			},
		};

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
		const response = responseKey ? { ...handled, credentialResponseEncryptionJwk: responseKey.jwk } : handled;
		this.sendSignResponse(request.flowId, request.messageId, signal, response);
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
			if (response.clientAttestation) msg.client_attestation = response.clientAttestation;
			if (response.clientAttestationPoP) msg.client_attestation_pop = response.clientAttestationPoP;
			if (response.dpopKeyId) msg.dpop_key_id = response.dpopKeyId;
			if (response.dpopProof) msg.dpop_proof = response.dpopProof;
			if (response.credentialResponseEncryptionJwk) msg.credential_response_encryption_jwk = response.credentialResponseEncryptionJwk;
			if (response.credentialCount !== undefined) msg.credential_count = response.credentialCount;
			if (response.transactionId) msg.transaction_id = response.transactionId;
			if (response.interval !== undefined) msg.interval = response.interval;
		}

		try {
			this.ws!.send(JSON.stringify(msg));
		} catch (err) {
			logger.error('Failed to send sign response:', err);
		}
	}

	// A dropped socket ends the current flow. Only a new issuance can reconnect.
	private handleDisconnect(): void {
		this.opening?.reject(new Error('WebSocket disconnected'));
		this.opening = undefined;
		for (const pending of this.pending.values()) {
			clearTimeout(pending.timeout);
			pending.reject(new Error('WebSocket disconnected'));
		}
		this.pending.clear();
		this.ws = null;
		this.currentFlowId = null;
		this.responseKeys.clear();
		this.#abortAllFlows();
	}

	private send(message: Record<string, unknown>): Promise<ServerMessage> {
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
			}, this.requestTimeout);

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

	private emitError(error: Error): void {
		Array.from(this.errorCallbacks).forEach(callback => {
			try {
				callback(error);
			} catch (e) {
				logger.error('Error in error callback:', e);
			}
		});
	}
}

// =============================================================================
// Utility Functions
// =============================================================================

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

/** Whether a generate_proof request names any proof type the wallet should produce. */
function hasProofTypes(proofTypesSupported: unknown): boolean {
	return !!proofTypesSupported && typeof proofTypesSupported === 'object' && Object.keys(proofTypesSupported).length > 0;
}
