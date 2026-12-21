import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { WscdManagerClientContext } from '@/context/WscdManagerClientContext';
import { issue, prepareRemoteIssuance, saveIssuedCopies, type IssuanceServices } from '@/lib/wallet-core/issue';
import { authorizeInWindow } from '@/lib/wallet-core/authorization';
import { walletNetwork } from '@/lib/wallet-core/network';
import { useOIDFlowTransportSafe } from '@/context/OIDFlowTransportContext';
import { CredentialOfferSchema } from 'wallet-common';
import type { OID4VCIFlowResult } from '@/lib/openid-flow/types/OID4VCITypes';
import type { OIDFlowActiveTransportType, OIDFlowProgressEvent } from '@/lib/openid-flow/types/OIDFlowTypes';
import { DISPLAY_ISSUANCE_WARNINGS, OPENID4VCI_REDIRECT_URI } from '@/config';
import SessionContext from '@/context/SessionContext';
import { deriveHolderKidFromCredential } from '@/lib/verifiable-credentials';
import CredentialsContext from '@/context/CredentialsContext';
import { dispatchCredentialNotifications } from '@/lib/openid-flow/utils/credentialNotifications';
import { OIDFlowError } from '@/lib/openid-flow/errors';
import { SerializedClientAuthMaterial } from '@/lib/openid-flow/OIDFlowClientAuthMaterial';

export interface UseOID4VCIFlowOptions {
	review?: IssuanceServices['review'];
	txCode?: IssuanceServices['txCode'];
	authorize?(origin: string, open: () => Promise<string>): Promise<string>;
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
	ready: boolean;
	/**
	 * Start an OID4VCI flow with a credential offer URI
	 */
	handleCredentialOffer: (credentialOfferUri: URL) => Promise<OID4VCIFlowResult>;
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
	handleReceivedCredentials: (receipt: OID4VCIFlowResult) => Promise<OID4VCIFlowResult>;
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

/** Pin the deployment's chosen transport for one offer and its callbacks. */
export function useOID4VCIFlow(options: UseOID4VCIFlowOptions = {}): UseOID4VCIFlowReturn {
	const { onProgress, onError, onIssuanceWarnings, review, txCode, authorize } = options;

	const { credentialEngine } = useContext(CredentialsContext);
	const session = useContext(SessionContext);
	const { keystore, oidFlowClientAuthMaterialManager } = session;
	const current = useRef(session);
	current.current = session;
	const keys = useContext(WscdManagerClientContext)?.wscdManagerClient;
	const transportContext = useOIDFlowTransportSafe();

	const abortRef = useRef<AbortController>(new AbortController());
	const [isLoading, setIsLoading] = useState(false);
	const [error, setError] = useState<Error | null>(null);

	const transportType = transportContext?.transportType ?? 'none';
	const transport = transportContext?.transport;
	const account = keystore?.isOpen() ? keystore.getUserHandleB64u() : null;
	const owner = useRef<string | null>(null);

	// The latest transport, for the unmount cleanup below (which runs once).
	const transportRef = useRef(transport);
	transportRef.current = transport;

	/**
	 * Cleanup on unmount: abort the flow, and tell the transport so it drops what it holds for it
	 * (a response-encryption key and what it decrypted).
	 */
	useEffect(() => {
		const controller = new AbortController();
		abortRef.current = controller;
		return () => {
			controller.abort();
			transportRef.current?.releaseFlow?.();
		}
	}, [account]);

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

	const checkAccount = useCallback((signal: AbortSignal) => {
		signal.throwIfAborted();
		const store = current.current.keystore;
		if (!account || !store?.isOpen() || account !== store.getUserHandleB64u()) throw new Error('Wallet session ended');
	}, [account]);

	const issueLocally = useCallback(async (url: URL): Promise<OID4VCIFlowResult> => {
		const signal = abortRef.current.signal;
		if (owner.current && owner.current !== account) throw new Error('Wallet session ended');
		owner.current = account;
		const check = () => checkAccount(signal);
		check();
		if (!account || !keys || !review || !txCode) throw new Error('Wallet unavailable');
		const values = ['credential_offer', 'credential_offer_uri'].flatMap(name => url.searchParams.getAll(name));
		if (values.length !== 1 || !values[0]) throw new Error('Invalid credential offer');
		const result = await issue('openid-credential-offer:' + url.search, {
			account, keys, signal, check, ...walletNetwork(session, signal),
			review,
			txCode,
			authorization: authorize ? {
				redirectUri: OPENID4VCI_REDIRECT_URI,
				authorize: url => authorize(new URL(url).origin, () => {
					check();
					return authorizeInWindow(url, OPENID4VCI_REDIRECT_URI, signal);
				}),
			} : undefined,
			save: (copies, ensureCurrent) => saveIssuedCopies(() => current.current, copies, ensureCurrent),
		});
		check();
		return { success: result.status === 'issued' };
	}, [session, keys, account, review, txCode, authorize, checkAccount]);

	/**
	 * Handle credential offer using the appropriate transport
	 */
	const handleCredentialOffer = useCallback(async (
		credentialOfferUrl: URL
	): Promise<OID4VCIFlowResult> => {
		setIsLoading(true);
		setError(null);
		const signal = abortRef.current.signal;

		try {
			if (transportType === 'direct') return await issueLocally(credentialOfferUrl);
			validateCredentialOffer(credentialOfferUrl);

			// WebSocket transport: delegate to backend
			if (transportType === 'websocket' && transport) {
				checkAccount(signal);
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

					checkAccount(signal);

					if (result.authorizationUrl && result.authorizationContext) {
						// Persist the flow's client-held key (+ its WIA) so the
						// post-redirect token leg reuses it: the issuer binds the
						// WIA to the issuance session, so PAR and token must carry
						// the same one. Survives the redirect via sessionStorage,
						// the same channel code_verifier already uses.
						const clientAuthKey = await oidFlowClientAuthMaterialManager.exportAuthMaterial();
						// Save pending flow state for resumption after redirect
						checkAccount(signal);
						if (!account || !result.issuerState) throw new Error('Missing authorization state');
						savePendingFlow({
							account,
							flowId: result.transactionId,
							codeVerifier: result.codeVerifier,
							state: result.issuerState,
							authorizationContext: result.authorizationContext,
							credentialOffer: result.credentialOffer
								? JSON.stringify(result.credentialOffer)
								: undefined,
							clientAuthKey,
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
			if (!signal.aborted) {
				transport?.releaseFlow?.();
			}
			if (signal.aborted) {
				return { success: false, error: { code: 'ABORTED', message: 'Flow cancelled' } };
			}

			// Keep issuer responses, grant details and host exceptions out of the UI and logs.
			const error = transportType === 'direct' ? new Error('Local credential issuance failed')
				: err instanceof Error ? err : new Error(String(err));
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
	}, [transportType, transport, onProgress, onError, validateCredentialOffer, checkAccount, account, oidFlowClientAuthMaterialManager, issueLocally]);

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
		const signal = abortRef.current.signal;

		try {
			// WebSocket transport: continue flow on backend
			if (transportType === 'websocket' && transport) {
				checkAccount(signal);
				const storedFlow = loadAndClearPendingFlow();
				if (!storedFlow || !state || state !== storedFlow.state || account !== storedFlow.account) {
					throw new Error('Authorization response does not belong to this wallet session');
				}

				// Reuse the PAR leg's client-held key + WIA so this token leg
				// presents the identical attestation the issuer bound to the
				// issuance session (see savePendingFlow above).
				if (storedFlow.clientAuthKey) {
					oidFlowClientAuthMaterialManager.seedMaterial(storedFlow.clientAuthKey);
				}

				const unsubscribeProgress = onProgress
					? transport.onProgress(onProgress)
					: () => {};

				try {
					// Resumption: pass saved offer + auth code to start fresh backend flow
					const result = await transport.startOID4VCIFlow({
						credentialOffer: storedFlow.credentialOffer,
						authorizationCode: authCode,
						codeVerifier: storedFlow.codeVerifier,
						state,
						authorizationResponseIssuer: iss,
						authorizationContext: storedFlow.authorizationContext,
						redirectUri: OPENID4VCI_REDIRECT_URI,
					});

					checkAccount(signal);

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
			if (!signal.aborted) {
				transport?.releaseFlow?.();
			}
			if (signal.aborted) {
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
	}, [transportType, transport, onProgress, onError, checkAccount, account, oidFlowClientAuthMaterialManager]);

	/**
	 * Request credentials with pre-authorized code flow
	 */
	const requestWithPreAuthorization = useCallback(async (
		preAuthorizedCode: string,
		txCodeInput?: string
	): Promise<OID4VCIFlowResult> => {
		setIsLoading(true);
		setError(null);
		const signal = abortRef.current.signal;

		try {
			// WebSocket transport
			if (transportType === 'websocket' && transport) {
				checkAccount(signal);
				const unsubscribeProgress = onProgress
					? transport.onProgress(onProgress)
					: () => {};

				try {
					const result = await transport.startOID4VCIFlow({
						preAuthorizedCode,
						txCodeInput,
					});

					checkAccount(signal);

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
			if (!signal.aborted) {
				transport?.releaseFlow?.();
			}
			if (signal.aborted) {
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
			setIsLoading(false);
		}
	}, [transportType, transport, onProgress, onError, checkAccount]);

	/**
	 * Handle received credentials: validate, store in wallet, and notify.
	 */
	const handleReceivedCredentials = useCallback(async (receipt: OID4VCIFlowResult): Promise<OID4VCIFlowResult> => {
		setIsLoading(true);
		setError(null);

		const signal = abortRef.current.signal;
		const check = () => checkAccount(signal);

		try {
			check();
			if (!account || !review) throw new Error('Wallet unavailable');

			const { credentialParsingEngine } = await credentialEngine;
			const { copies, warnings, accepted } = await prepareRemoteIssuance(
				receipt, { ...walletNetwork(current.current, signal), account, review, check },
				credentialParsingEngine, deriveHolderKidFromCredential,
			);
			check();
			if (warnings.length && DISPLAY_ISSUANCE_WARNINGS && onIssuanceWarnings) {
				const consent = await onIssuanceWarnings(warnings);
				if (!consent) throw new Error('User declined to store credential due to warnings');
			}

			await saveIssuedCopies(() => current.current, copies, check);

			// OID4VCI §11: once credentials are stored, send credential_accepted.
			dispatchCredentialNotifications(transport, accepted, receipt.flowId);

			return { success: true };
		} catch {
			if (signal.aborted) {
				return { success: false, error: { code: 'ABORTED', message: 'Flow cancelled' } };
			}

			// A parser or key-provider error can contain private credential data.
			const error = new Error('Could not store issued credentials');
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
	}, [credentialEngine, onError, onIssuanceWarnings, checkAccount, transport, account, review]);

	return {
		ready: transportType !== 'direct' || (!!keys && !!account && (!owner.current || account === owner.current)),
		handleCredentialOffer,
		handleAuthorizationResponse,
		requestWithPreAuthorization,
		handleReceivedCredentials,
		transportType,
		isLoading,
		error,
		clearError,
	};
}

// Storage key for pending OID4VCI flow state
const OID4VCI_PENDING_FLOW_KEY = 'oid4vci_pending_flow';

export interface PendingOID4VCIFlow {
	account: string;
	flowId?: string;
	codeVerifier?: string;
	state?: string;
	authorizationContext?: string;
	credentialOffer?: string;
	clientAuthKey?: SerializedClientAuthMaterial;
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
		if (!Number.isSafeInteger(flow.timestamp) || Date.now() - flow.timestamp > 5 * 60 * 1000) {
			return null;
		}
		return flow;
	} catch {
		return null;
	}
}

export default useOID4VCIFlow;
