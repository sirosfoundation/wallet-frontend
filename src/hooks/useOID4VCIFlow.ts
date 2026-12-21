import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { useOIDFlowTransportSafe } from '@/context/OIDFlowTransportContext';
import { CredentialOfferSchema, CredentialReusePolicySchema, VerifiableCredentialFormat } from 'wallet-common';
import type { ParsingEngineI } from 'wallet-common';
import type { OID4VCIFlowResult } from '@/lib/openid-flow/types/OID4VCITypes';
import type { OIDFlowActiveTransportType, OIDFlowProgressEvent } from '@/lib/openid-flow/types/OIDFlowTypes';
import { DISPLAY_ISSUANCE_WARNINGS, OPENID4VCI_REDIRECT_URI } from '@/config';
import SessionContext from '@/context/SessionContext';
import { toast } from '@/context/toaster';
import { deriveHolderKidFromCredential } from '@/lib/verifiable-credentials';
import type { DiffInput } from '@/lib/verifiable-credentials';
import { diffCredentials } from '@/lib/verifiable-credentials/diff';
import CredentialsContext from '@/context/CredentialsContext';
import { logger } from '@/logger';
import { dispatchCredentialNotifications } from '@/lib/openid-flow/utils/credentialNotifications';
import { OIDFlowError } from '@/lib/openid-flow/errors';
import { SerializedClientAuthMaterial } from '@/lib/openid-flow/OIDFlowClientAuthMaterial';
import { WalletStateExtension } from '@/services/WalletStateSchema';
import { generateRandomIdentifier } from '@/lib/utils/generateRandomIdentifier';
import { parseOID4VCIRefreshEntry, serializeOID4VCIRefreshEntry } from '@/services/extensions/oid4vci-refresh';
import { useOpenID4VCIHelper } from '@/lib/services/OpenID4VCIHelper';

// Held by every OID4VCI flow, so a background refresh never overlaps a page flow.
export const OID4VCI_FLOW_LOCK = 'oid4vci-flow';

const ConfigurationReusePolicySchema = z.object({
	credential_metadata: z.object({ credential_reuse_policy: CredentialReusePolicySchema }),
});

export interface UseOID4VCIFlowOptions {
	/**
	 * Called when flow progress updates
	 */
	onProgress?: (event: OIDFlowProgressEvent) => void;
	/**
	 * Called when an error occurs
	 */
	onError?: (error: Error) => void;
	/**
	 * Called when credential has warnings. Return true to proceed, false to abort.
	 */
	onIssuanceWarnings?: (warnings: Array<{ code: string }>) => Promise<boolean>;
}

export interface UseOID4VCIFlowReturn {
	/**
	 * Start an OID4VCI flow with a credential offer URI
	 */
	handleCredentialOffer: (credentialOfferUri: URL, replacesBatchId?: number) => Promise<OID4VCIFlowResult>;
	/**
	 * Continue flow with authorization code (after redirect)
	 */
	handleAuthorizationResponse: (authCode: string, state?: string, iss?: string) => Promise<OID4VCIFlowResult>;
	/**
	 * Continue flow with pre-authorized code and optional TX code
	 */
	requestWithPreAuthorization: (
		preAuthorizedCode: string,
		txCodeInput?: string
	) => Promise<OID4VCIFlowResult>;
	/**
	 * Handle received credentials: validate, store in wallet, and notify
	 */
	handleReceivedCredentials: (
		credentials: OID4VCIFlowResult['credentials'],
		credentialIssuerIdentifier?: string,
		credentialConfigurationId?: string,
		flowId?: string,
		refresh?: Pick<OID4VCIFlowResult, 'refreshToken' | 'dpopJwk' | 'dpopKeyId'>,
		replacesBatchId?: number,
	) => Promise<OID4VCIFlowResult>;
	/**
	 * Renew a credential batch with its stored refresh token, without user
	 * interaction.
	 */
	refreshCredential: (batchId: number) => Promise<OID4VCIFlowResult>;
	/**
	 * Reissue a credential batch through a new authorization at the issuer,
	 * which redirects the user to log in.
	 */
	reissueCredential: (batchId: number) => Promise<OID4VCIFlowResult>;
	/**
	 * Current transport type being used
	 */
	transportType: OIDFlowActiveTransportType;
	/**
	 * Whether a flow is currently in progress
	 */
	isLoading: boolean;
	/**
	 * Last error if any
	 */
	error: Error | null;
	/**
	 * Clear the last error
	 */
	clearError: () => void;
}

/**
 * Hook for credential issuance flows with transport abstraction
 *
 * Automatically selects the appropriate transport based on configuration:
 * - WebSocket: Delegates entire flow to backend over persistent connection
 * - HTTP: Uses existing IOpenID4VCI implementation with HTTP proxy
 * - Direct: (Future) Browser makes direct CORS requests
 */
export function useOID4VCIFlow(options: UseOID4VCIFlowOptions = {}): UseOID4VCIFlowReturn {
	const { onProgress, onError, onIssuanceWarnings } = options;

	const { credentialEngine } = useContext(CredentialsContext);
	const { api, keystore, oidFlowClientAuthMaterialManager } = useContext(SessionContext);
	const { getCredentialIssuerMetadata } = useOpenID4VCIHelper();
	const transportContext = useOIDFlowTransportSafe();

	const abortRef = useRef<AbortController>(new AbortController());
	const [isLoading, setIsLoading] = useState(false);
	const [error, setError] = useState<Error | null>(null);

	// Track offer state from handleCredentialOffer for use in requestWithPreAuthorization.
	// Uses useRef to avoid stale closure issues in useCallback — the ref always
	// reflects the latest value without needing to be in dependency arrays.
	const offerStateRef = useRef<{
		credentialIssuer: string;
		selectedCredentialConfigurationId: string;
	} | null>(null);

	const transportType = transportContext?.transportType ?? 'none';
	const transport = transportContext?.transport;

	// The latest transport, for the unmount cleanup below (which runs once).
	const transportRef = useRef(transport);
	transportRef.current = transport;

	/**
	 * Cleanup on unmount: abort the flow, and tell the transport so it drops what it holds for it
	 * (a response-encryption key and what it decrypted).
	 */
	useEffect(() => {
		const controller = abortRef.current;
		return () => {
			controller.abort();
			transportRef.current?.releaseFlow?.();
		}
	}, []);

	/**
	 * Assert that the flow has not been aborted. Used to short-circuit after aborting.
	 */
	const assertNotAborted = useCallback(() => {
		if (abortRef.current.signal.aborted) {
			throw new Error('Flow aborted');
		}
	}, []);

	const clearError = useCallback(() => {
		setError(null);
		transportContext?.clearError?.();
	}, [transportContext]);

	/**
	 * Validate a credential offer URI by parsing parameters through CredentialOfferSchema.
	 * This provides defense-in-depth: even when the backend handles the flow (WebSocket),
	 * the frontend validates the offer structure before dispatching.
	 *
	 * For `credential_offer_uri` (fetch-based) offers, validation is deferred to the
	 * backend/service since the frontend hasn't fetched the offer content yet.
	 */
	const validateCredentialOffer = useCallback((credentialOfferUrl: URL): void => {
		const inlineOffer = credentialOfferUrl.searchParams.get('credential_offer');
		if (inlineOffer) {
			// Throws ZodError if the offer is malformed — caught by the outer try/catch
			CredentialOfferSchema.parse(JSON.parse(inlineOffer));
		}
		// credential_offer_uri: content not available yet, validated when fetched
	}, []);

	/**
	 * Handle credential offer using the appropriate transport
	 */
	const handleCredentialOffer = useCallback(async (
		credentialOfferUrl: URL,
		replacesBatchId?: number,
	): Promise<OID4VCIFlowResult> => {
		setIsLoading(true);
		setError(null);

		try {
			// Validate inline offers before dispatching to any transport
			validateCredentialOffer(credentialOfferUrl);

			// WebSocket transport: delegate to backend
			if (transportType === 'websocket' && transport) {
				const credentialOfferUri = credentialOfferUrl.searchParams.get('credential_offer_uri') || undefined;
				const credentialOffer = credentialOfferUrl.searchParams.get('credential_offer') || undefined;

				if (!credentialOfferUri && !credentialOffer) {
					throw new Error('WebSocket transport requires credential_offer_uri or credential_offer parameter');
				}

				if (credentialOfferUri && credentialOffer) {
					throw new Error('WebSocket transport should not have both credential_offer_uri and credential_offer parameters');
				}

				// Subscribe to progress events for this flow
				const unsubscribeProgress = onProgress
					? transport.onProgress(onProgress)
					: () => {};
				const unsubscribeError = onError
					? transport.onError(onError)
					: () => {};

				try {
					const result = await transport.startOID4VCIFlow({
						credentialOfferUri,
						credentialOffer,
						redirectUri: OPENID4VCI_REDIRECT_URI,
					});

					assertNotAborted();

					if (result.authorizationUrl && result.authorizationContext) {
						// Persist the flow's client-held key (+ its WIA) so the
						// post-redirect token leg reuses it: the issuer binds the
						// WIA to the issuance session, so PAR and token must carry
						// the same one. Survives the redirect via sessionStorage,
						// the same channel code_verifier already uses.
						const clientAuthKey = await oidFlowClientAuthMaterialManager.exportAuthMaterial();
						// Save pending flow state for resumption after redirect
						savePendingFlow({
							flowId: result.transactionId,
							codeVerifier: result.codeVerifier,
							state: result.issuerState,
							authorizationContext: result.authorizationContext,
							credentialOffer: result.credentialOffer
								? JSON.stringify(result.credentialOffer)
								: undefined,
							clientAuthKey,
							replacesBatchId,
							timestamp: Date.now(),
						});
					}

					if (!result.success && result.error) {
						throw new OIDFlowError(result.error);
					}

					return result;
				} finally {
					unsubscribeProgress();
					unsubscribeError();
				}
			}

			// HTTP proxy transport: use existing implementation
			if (transportType === 'http_proxy') {
				throw new OIDFlowError({
					code: 'DISCONTINUED_HTTP_PROXY_FLOW',
					message: 'HTTP proxy transport flow is discontinued. Please use WebSocket transport instead.',
				});
			}

			throw new Error('No transport available for credential issuance');
		} catch (err) {
			// The flow failed locally: nothing it held may outlive it. (An abort was already released on
			// unmount; releasing again here could hit a flow started since.)
			if (!abortRef.current.signal.aborted) {
				transport?.releaseFlow?.();
			}
			if (abortRef.current.signal.aborted) {
				return { success: false, error: { code: 'ABORTED', message: 'Flow cancelled' } };
			}

			const error = err instanceof Error ? err : new Error(String(err));
			setError(error);
			onError?.(error);
			return {
				success: false,
				error: {
					code: 'FLOW_ERROR',
					message: error.message,
				},
			};
		} finally {
			setIsLoading(false);
		}
	}, [transportType, transport, onProgress, onError, validateCredentialOffer, assertNotAborted, oidFlowClientAuthMaterialManager]);

	/**
	 * Handle authorization response (after OAuth redirect)
	 */
	const handleAuthorizationResponse = useCallback(async (
		authCode: string,
		state?: string,
		iss?: string,
	): Promise<OID4VCIFlowResult> => {
		setIsLoading(true);
		setError(null);

		try {
			// WebSocket transport: continue flow on backend
			if (transportType === 'websocket' && transport) {
				const unsubscribeProgress = onProgress
					? transport.onProgress(onProgress)
					: () => {};

				const storedFlow = loadAndClearPendingFlow();

				if (state !== storedFlow?.state) throw new Error('State mismatch in authorization response');

				// Reuse the PAR leg's client-held key + WIA so this token leg
				// presents the identical attestation the issuer bound to the
				// issuance session (see savePendingFlow above).
				if (storedFlow?.clientAuthKey) {
					oidFlowClientAuthMaterialManager.seedMaterial(storedFlow.clientAuthKey);
				}

				try {
					// Resumption: pass saved offer + auth code to start fresh backend flow
					const result = await transport.startOID4VCIFlow({
						credentialOffer: storedFlow?.credentialOffer,
						authorizationCode: authCode,
						codeVerifier: storedFlow?.codeVerifier,
						state,
						authorizationResponseIssuer: iss,
						authorizationContext: storedFlow?.authorizationContext,
						redirectUri: OPENID4VCI_REDIRECT_URI,
					});

					assertNotAborted();

					if (!result.success && result.error) {
						throw new OIDFlowError(result.error);
					}

					return { ...result, replacesBatchId: storedFlow?.replacesBatchId };
				} finally {
					unsubscribeProgress();
				}
			}

			// HTTP proxy transport: use existing implementation
			if (transportType === 'http_proxy') {
				throw new OIDFlowError({
					code: 'DISCONTINUED_HTTP_PROXY_FLOW',
					message: 'HTTP proxy transport flow is discontinued. Please use WebSocket transport instead.',
				});
			}

			throw new Error('No transport available');

		} catch (err) {
			// The flow failed locally: nothing it held may outlive it. (An abort was already released on
			// unmount; releasing again here could hit a flow started since.)
			if (!abortRef.current.signal.aborted) {
				transport?.releaseFlow?.();
			}
			if (abortRef.current.signal.aborted) {
				return { success: false, error: { code: 'ABORTED', message: 'Flow cancelled' } };
			}

			const error = err instanceof Error ? err : new Error(String(err));
			setError(error);
			onError?.(error);
			return {
				success: false,
				error: {
					code: 'AUTH_RESPONSE_ERROR',
					message: error.message,
				},
			};
		} finally {
			setIsLoading(false);
		}
	}, [transportType, transport, onProgress, onError, assertNotAborted, oidFlowClientAuthMaterialManager]);

	/**
	 * Request credentials with pre-authorized code flow
	 */
	const requestWithPreAuthorization = useCallback(async (
		preAuthorizedCode: string,
		txCodeInput?: string
	): Promise<OID4VCIFlowResult> => {
		setIsLoading(true);
		setError(null);

		try {
			// WebSocket transport
			if (transportType === 'websocket' && transport) {
				const unsubscribeProgress = onProgress
					? transport.onProgress(onProgress)
					: () => {};

				try {
					const result = await transport.startOID4VCIFlow({
						preAuthorizedCode,
						txCodeInput,
					});

					assertNotAborted();

					if (!result.success && result.error) {
						throw new OIDFlowError(result.error);
					}

					return result;
				} finally {
					unsubscribeProgress();
				}
			}

			// HTTP proxy transport: use existing implementation
			if (transportType === 'http_proxy') {
				throw new OIDFlowError({
					code: 'DISCONTINUED_HTTP_PROXY_FLOW',
					message: 'HTTP proxy transport flow is discontinued. Please use WebSocket transport instead.',
				});
			}

			throw new Error('No transport available');

		} catch (err) {
			// The flow failed locally: nothing it held may outlive it. (An abort was already released on
			// unmount; releasing again here could hit a flow started since.)
			if (!abortRef.current.signal.aborted) {
				transport?.releaseFlow?.();
			}
			if (abortRef.current.signal.aborted) {
				return { success: false, error: { code: 'ABORTED', message: 'Flow cancelled' } };
			}

			const error = err instanceof Error ? err : new Error(String(err));
			setError(error);
			onError?.(error);
			return {
				success: false,
				error: {
					code: 'PREAUTH_ERROR',
					message: error.message,
				},
			};
		} finally {
			offerStateRef.current = null;
			setIsLoading(false);
		}
	}, [transportType, transport, onProgress, onError, assertNotAborted]);

	/**
	 * Handle received credentials: validate, store in wallet, and notify.
	 */
	const handleReceivedCredentials = useCallback(async (
		credentials: OID4VCIFlowResult['credentials'],
		credentialIssuerIdentifier?: OID4VCIFlowResult['credentialIssuerIdentifier'],
		credentialConfigurationId?: OID4VCIFlowResult['selectedCredentialConfigurationId'],
		flowId?: OID4VCIFlowResult['flowId'],
		refresh?: Pick<OID4VCIFlowResult, 'refreshToken' | 'dpopJwk' | 'dpopKeyId'>,
		replacesBatchId?: number,
	): Promise<OID4VCIFlowResult> => {
		setIsLoading(true);
		setError(null);

		const credentialIssuer = credentialIssuerIdentifier ?? '';

		try {
			if (!credentials || credentials.length === 0) throw new Error('No credentials to store');

			const batches = groupByConfiguration(credentials, credentialConfigurationId ?? '');

			const { credentialParsingEngine } = await credentialEngine;

			const batchIdBase = Date.now();
			const plannedBatches = [...batches].map(([configurationId, batch], index) => ({
				batchId: batchIdBase + index,
				configurationId,
				batch,
			}));

			const prepared = await Promise.all(plannedBatches.map(({ batchId, configurationId, batch }) =>
				prepareBatch(batch, {
					batchId,
					credentialIssuer,
					credentialConfigurationId: configurationId,
					parsingEngine: credentialParsingEngine,
				}),
			));

			const credentialsToStore = prepared.flatMap(b => b.credentialsToStore);
			const warnings = prepared.flatMap(b => b.warnings);

			if (warnings.length > 0) {
				if (DISPLAY_ISSUANCE_WARNINGS && onIssuanceWarnings) {
					const consent = await onIssuanceWarnings(warnings);
					if (!consent) throw new Error('User declined to store credential due to warnings');
				}
			}

			assertNotAborted();

			const extensions: { namespace: string, key: string, value: string }[] = [];
			if (refresh?.refreshToken) {
				// Client-held key: only in memory, so store it with the token.
				const clientKey = refresh.dpopKeyId
					? await oidFlowClientAuthMaterialManager.exportAuthMaterial()
					: undefined;

				if (refresh.dpopKeyId && clientKey?.dpopKeyId !== refresh.dpopKeyId) {
					logger.warn('DPoP key for refresh token not found, renewal will not be possible');
				} else {
					// Without metadata the reissuer falls back to its defaults.
					// @todo set a short timeout once HttpClient supports it (#422),
					// this must not hold up storing.
					const issuerMetadata = credentialIssuer
						? (await getCredentialIssuerMetadata(credentialIssuer, true))?.metadata
						: undefined;

					for (const { batchId, configurationId } of plannedBatches) {
						const reusePolicy = ConfigurationReusePolicySchema.safeParse(
							issuerMetadata?.credential_configurations_supported?.[configurationId],
						).data?.credential_metadata.credential_reuse_policy;

						extensions.push({
							namespace: WalletStateExtension.OID4VCI_REFRESH,
							key: String(batchId),
							value: serializeOID4VCIRefreshEntry({
								refreshToken: refresh.refreshToken,
								dpopJwk: clientKey?.privateJwk ?? (refresh.dpopJwk && JSON.parse(refresh.dpopJwk)),
								credentialIssuerIdentifier: credentialIssuer,
								credentialConfigurationId: configurationId,
								reusePolicy,
							}),
						});
						logger.debug('Stored refresh token with batchId', batchId);
					}
				}
			}

			const [, privateData, commit] = await keystore.addCredentials(
				credentialsToStore,
				extensions,
				{ replacesBatchId },
			);

			assertNotAborted();
			await api.updatePrivateData(privateData);
			await commit();

			if (!replacesBatchId) {
				toast('newCredential');
			}

			// OID4VCI §11: once credentials are stored, send credential_accepted.
			dispatchCredentialNotifications(transport, credentials, flowId);

			return { success: true };
		} catch (err) {
			if (abortRef.current.signal.aborted) {
				return { success: false, error: { code: 'ABORTED', message: 'Flow cancelled' } };
			}

			const error = err instanceof Error ? err : new Error(String(err));
			setError(error);
			onError?.(error);
			return {
				success: false,
				error: {
					code: 'STORE_ERROR',
					message: error.message,
				},
			};
		} finally {
			setIsLoading(false);
		}
	}, [api, keystore, credentialEngine, onError, onIssuanceWarnings, assertNotAborted, transport, oidFlowClientAuthMaterialManager, getCredentialIssuerMetadata]);

	/**
	 * Renew a credential batch with its stored refresh token.
	 */
	const refreshCredential = useCallback(async (
		batchId: number,
	): Promise<OID4VCIFlowResult> => {
		setIsLoading(true);
		setError(null);

		try {
			if (transportType !== 'websocket' || !transport) {
				throw new Error('No transport available');
			}

			const walletState = keystore.getCalculatedWalletState();
			const entry = parseOID4VCIRefreshEntry(
				walletState?.extensions?.[WalletStateExtension.OID4VCI_REFRESH]?.[String(batchId)],
			);

			// A hardware-bound token (dpopKid) can't be used from here yet.
			if (!entry || entry.dpopKid !== undefined) {
				return {
					success: false,
					error: {
						code: 'REFRESH_NOT_POSSIBLE',
						message: 'No usable refresh token for this credential',
					},
				};
			}

			let dpopKeyId: string | undefined;
			if (entry.dpopJwk) {
				// The token is bound to this key, so the renewal has to sign with it.
				const { d: _d, ...publicJwk } = entry.dpopJwk;
				dpopKeyId = generateRandomIdentifier(16);
				oidFlowClientAuthMaterialManager.seedMaterial({
					dpopKeyId,
					privateJwk: entry.dpopJwk,
					publicJwk,
				});
			}

			const unsubscribeProgress = onProgress
				? transport.onProgress(onProgress)
				: () => {};

			let result: OID4VCIFlowResult;
			try {
				result = await transport.startOID4VCIFlow({
					renewal: {
						refreshToken: entry.refreshToken,
						credentialIssuer: entry.credentialIssuerIdentifier,
						credentialConfigurationId: entry.credentialConfigurationId,
						dpopKeyId,
					},
					redirectUri: OPENID4VCI_REDIRECT_URI,
				});
			} finally {
				unsubscribeProgress();
			}

			assertNotAborted();

			// The backend reports any token endpoint rejection as TOKEN_ERROR (expired, revoked, ...).
			if (result.error?.code === 'TOKEN_ERROR') {
				oidFlowClientAuthMaterialManager.clear();
				return result;
			}

			if (!result.success && result.error) {
				throw new OIDFlowError(result.error);
			}

			// if no new refresh token is issued, the old one stays valid.
			if (!result.refreshToken) {
				return { ...result, refreshToken: entry.refreshToken, dpopKeyId };
			}

			return result;
		} catch (err) {
			if (abortRef.current.signal.aborted) {
				return { success: false, error: { code: 'ABORTED', message: 'Flow cancelled' } };
			}

			const error = err instanceof Error ? err : new Error(String(err));
			setError(error);
			onError?.(error);
			return {
				success: false,
				error: {
					code: err instanceof OIDFlowError ? err.code : 'REFRESH_ERROR',
					message: error.message,
				},
			};
		} finally {
			setIsLoading(false);
		}
	}, [transportType, transport, keystore, onProgress, onError, assertNotAborted, oidFlowClientAuthMaterialManager]);

	/**
	 * Reissue a credential batch with a new authorization code flow.
	 */
	const reissueCredential = useCallback(async (
		batchId: number,
	): Promise<OID4VCIFlowResult> => {
		const credential = keystore.getCalculatedWalletState()?.credentials
			.find((c) => c.batchId === batchId);

		if (!credential?.credentialIssuerIdentifier || !credential.credentialConfigurationId) {
			const error = new OIDFlowError({
				code: 'REISSUANCE_NOT_POSSIBLE',
				message: 'Credential has no issuer or configuration to reissue from',
			});
			setError(error);
			onError?.(error);
			return { success: false, error: { code: error.code, message: error.message } };
		}

		const offerUrl = new URL('openid-credential-offer://');
		offerUrl.searchParams.set('credential_offer', JSON.stringify({
			credential_issuer: credential.credentialIssuerIdentifier,
			credential_configuration_ids: [credential.credentialConfigurationId],
			grants: { authorization_code: {} },
		}));

		return await handleCredentialOffer(offerUrl, batchId);
	}, [keystore, handleCredentialOffer, onError]);

	return {
		handleCredentialOffer,
		handleAuthorizationResponse,
		requestWithPreAuthorization,
		handleReceivedCredentials,
		refreshCredential,
		reissueCredential,
		transportType,
		isLoading,
		error,
		clearError,
	};
}

// Storage key for pending OID4VCI flow state
const OID4VCI_PENDING_FLOW_KEY = 'oid4vci_pending_flow';

export interface PendingOID4VCIFlow {
	flowId?: string;
	codeVerifier?: string;
	state?: string;
	authorizationContext?: string;
	credentialOffer?: string;
	clientAuthKey?: SerializedClientAuthMaterial;
	replacesBatchId?: number;
	timestamp: number;
}

/**
 * Save pending flow state for resumption after same-tab redirect
 */
function savePendingFlow(flow: PendingOID4VCIFlow): void {
	sessionStorage.setItem(OID4VCI_PENDING_FLOW_KEY, JSON.stringify(flow));
}

/**
 * Load and clear pending flow state
 */
function loadAndClearPendingFlow(): PendingOID4VCIFlow | null {
	const stored = sessionStorage.getItem(OID4VCI_PENDING_FLOW_KEY);
	if (!stored) return null;

	sessionStorage.removeItem(OID4VCI_PENDING_FLOW_KEY);

	try {
		const flow = JSON.parse(stored) as PendingOID4VCIFlow;
		// Matches the backend's authorization_context lifetime
		if (Date.now() - flow.timestamp > 5 * 60 * 1000) {
			return null;
		}
		return flow;
	} catch {
		return null;
	}
}

type IssuedCredential = NonNullable<OID4VCIFlowResult['credentials']>[number];

/**
 * A batch holds one kind of credential, so each configuration gets its own.
 */
function groupByConfiguration(
	credentials: IssuedCredential[],
	fallbackId: string,
): Map<string, IssuedCredential[]> {
	const batches = new Map<string, IssuedCredential[]>();
	for (const c of credentials) {
		const id = c.credentialConfigurationId ?? fallbackId;
		batches.set(id, [...(batches.get(id) ?? []), c]);
	}
	return batches;
}

/**
 * Validates a batch and builds its storage entries.
 */
async function prepareBatch(
	batch: IssuedCredential[],
	{ batchId, credentialIssuer, credentialConfigurationId, parsingEngine }: {
		batchId: number;
		credentialIssuer: string;
		credentialConfigurationId: string;
		parsingEngine: ParsingEngineI;
	},
) {
	const formats = batch.map(c =>
		c.format ? c.format as VerifiableCredentialFormat : inferFormatFromCredential(c.credential)
	);
	const format = formats[0];
	if (formats.some(f => f !== format)) {
		throw new Error('Mixed credential formats in a single batch are not supported');
	}

	const credentialsToStore = await Promise.all(batch.map(async (c, idx) => {
		let kid = '';
		if (
			format === VerifiableCredentialFormat.VC_SDJWT ||
			format === VerifiableCredentialFormat.DC_SDJWT ||
			format === VerifiableCredentialFormat.MSO_MDOC
		) {
			kid = await deriveHolderKidFromCredential(c.credential, format) ?? '';
		}
		return {
			data: c.credential,
			format,
			kid,
			batchId,
			credentialIssuerIdentifier: credentialIssuer,
			credentialConfigurationId,
			instanceId: idx,
		};
	}));

	const parsedCredentials = await Promise.all(credentialsToStore.map(async ({ data }) => {
		const parseResult = await parsingEngine.parse({
			rawCredential: data,
			credentialIssuer: {
				credentialIssuerIdentifier: credentialIssuer,
				credentialConfigurationId,
			},
		});
		if (parseResult.success === false) {
			throw new Error(`Credential parsing failed: ${parseResult.error}`);
		}
		return parseResult.value;
	}));

	assertSameDataset(
		parsedCredentials.map(parsedCredential => ({
			format,
			parsedCredential,
		}))
	);

	const parsedCredential = parsedCredentials[0];

	return {
		credentialsToStore,
		parsedCredential,
		warnings: parsedCredential.warnings ?? [],
	};
}

/**
 * A batch MUST share one Credential Dataset.
 */
function assertSameDataset([first, ...rest]: DiffInput[]): void {
	for (const other of rest) {
		const result = diffCredentials(first, other);

		if (result.ok === false) {
			if (result.error === 'unsupported-format') return;
			throw new Error(`Credentials in a batch don't match: ${result.error}`);
		}

		if (result.value.length > 0) {
			throw new Error('Credentials in a batch have different claims');
		}
	}
}

/**
 * Infer credential format from the credential string
 */
function inferFormatFromCredential(credential: string): VerifiableCredentialFormat {
	try {
		const jwtPart = credential.split('~')[0];
		const headerB64 = jwtPart.split('.')[0];
		const header = JSON.parse(atob(headerB64.replace(/-/g, '+').replace(/_/g, '/')));

		if (header.typ === 'dc+sd-jwt') return VerifiableCredentialFormat.DC_SDJWT;
		if (header.typ === 'vc+sd-jwt') return VerifiableCredentialFormat.VC_SDJWT;
		if (header.typ === 'JWT' || header.typ === 'jwt_vc_json') return VerifiableCredentialFormat.JWT_VC_JSON;
	} catch (error) {
		logger.debug('Failed to parse credential as JWT for format inference', { error });
	}

	try {
		const bytes = Uint8Array.from(atob(credential.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
		if (
			(bytes[0] === 0xA2 && bytes[1] === 0x6A) ||
			(bytes[0] === 0xB9 && bytes[1] === 0x00)
		) {
			return VerifiableCredentialFormat.MSO_MDOC;
		}
	} catch (error) {
		logger.debug('Failed to parse credential as MSO for format inference', { error });
	}

	throw new Error('Unable to infer credential format');
}

export default useOID4VCIFlow;
