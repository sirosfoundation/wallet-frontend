/**
 * Hybrid OID4VP Flow Hook
 *
 * This hook provides a unified interface for verifiable presentation flows
 * that works across different transport types (HTTP proxy, WebSocket, Direct).
 *
 * Phase 4 of Transport Abstraction
 */

import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { useOIDFlowTransportSafe } from '@/context/OIDFlowTransportContext';
import SessionContext from '@/context/SessionContext';
import CredentialsContext, { ExtendedVcEntity } from '@/context/CredentialsContext';
import { matchCredentials, type CredentialsMatchedResult } from '@/lib/services/CredentialMatchingService';
import type {
	OID4VPFlowResult,
	OID4VPSelectedCredential,
	OID4VPVerifierInfo,
} from '@/lib/openid-flow/types/OID4VPTypes';
import type { OIDFlowActiveTransportType, OIDFlowProgressEvent } from '@/lib/openid-flow/types/OIDFlowTypes';
import { DcqlQuery } from 'dcql';
import { getLeastUsedCredentialInstance } from '@/lib/services/CredentialBatchHelper';
import { applySelectiveDisclosure } from '@/lib/verifiable-credentials';
import { zkpReqQueriesOf, zkpSelectionFor } from '@/lib/openid-flow/utils/zkp-req-facts';
import {
	matchZkpReqCredentials,
	withoutZkpReqQueries,
	withZkpRefusals,
	type ZkpReqMatchRefusal,
} from '@/lib/openid-flow/utils/zkp-req-matching';
import type { ZkpService } from '@/lib/zkp-service';
import { useZkpService } from './useZkpService';
import { OIDFlowError } from '@/lib/openid-flow/errors';
import { useOIDFlowSignHandler } from './useOIDFlowSignHandler';
import { DCAPIRequest, DCAPISession } from '@/lib/openid-flow/platforms/dc-api';
import { LocalStorageKeystore } from '@/services/LocalStorageKeystore';
import { BackendApi } from '@/api';
import { parseClientIdScheme, KeyMaterial } from 'wallet-common';
import { logger } from '@/logger';
import { ConformantCredentials } from '@/components/flows/PresentCredentialsFlow';

export interface OID4VPErrorActions {
	/**
	 * Call only after the user has seen the error.
	 * Resolves the verifier's redirect URI, if any.
	 */
	reportNoMatchingCredentials: () => Promise<string | undefined>;
}

export interface UseOID4VPFlowOptions {
	/**
	 * Called when flow progress updates
	 */
	onProgress?: (event: OIDFlowProgressEvent) => void;
	/**
	 * Called when an error occurs
	 */
	onError?: (error: Error, actions?: OID4VPErrorActions) => void;
	/**
	 * Callback to show credential selection UI
	 */
	onCredentialSelection?: (
		verifierInfo: OID4VPVerifierInfo,
		dcqlQuery: DcqlQuery.Input,
		conformantCredentialsMap: ConformantCredentials,
	) => Promise<Map<string, number>>;
}

export interface UseOID4VPFlowReturn {
	/**
	 * Start an OID4VP flow with an authorization request URI
	 */
	handleAuthorizationRequest: (
		authorizationRequestUrl: URL
	) => Promise<OID4VPFlowResult>;
	/**
	 * Handle credential selection by showing the configured UI and returning the user's selection
	 */
	handleCredentialSelection: (
		verifierInfo: OID4VPVerifierInfo,
		dcqlQuery?: DcqlQuery.Input,
		preMatchedCredentials?: Map<string, { credentials: number[]; requestedFields: Array<{ name?: string; path?: string[] }> }>,
		/** The verifier's `client_metadata`, which a `zkp_req` query needs. */
		clientMetadata?: Record<string, unknown>,
	) => Promise<OID4VPFlowResult>;
	/**
	 * Send authorization response with selected credentials
	 */
	sendAuthorizationResponse: (
		selectedCredentials: OID4VPSelectedCredential[]
	) => Promise<OID4VPFlowResult>;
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
	/**
	 * Handle DC API request - parse URL, match credentials, store session
	 */
	handleDCAPIRequest: (
		request: DCAPIRequest,
		selectedCredentialIDs: string[],
		verifiedOrigin: string,
	) => Promise<OID4VPFlowResult>;
	/**
	 * Send DC API response - sign, record history, send via session
	 */
	sendDCAPIResponse: (session: DCAPISession, credentials: OID4VPSelectedCredential[]) => Promise<OID4VPFlowResult>;
}

/**
 * Hook for verifiable presentation flows with transport abstraction
 *
 * Automatically selects the appropriate transport based on configuration:
 * - WebSocket: Delegates entire flow to backend over persistent connection
 * - HTTP: Uses existing IOpenID4VP implementation with HTTP proxy
 * - Direct: (Future) Browser makes direct CORS requests
 */
export function useOID4VPFlow(options: UseOID4VPFlowOptions = {}): UseOID4VPFlowReturn {
	const { onProgress, onError } = options;

	const transportContext = useOIDFlowTransportSafe();
	const { keystore, api } = useContext(SessionContext);
	// Null where the deployment serves no presenter: a `zkp_req` query then has
	// no reader and no prover, and is refused by name rather than silently
	// dropped from the match.
	const zkpService = useZkpService();
	const { vcEntityList } = useContext(CredentialsContext);
	const { signPresentation } = useOIDFlowSignHandler();

	const [isLoading, setIsLoading] = useState(false);
	const [error, setError] = useState<Error | null>(null);

	const transportType = transportContext?.transportType ?? 'none';
	const transport = transportContext?.transport;

	// The latest transport, for the unmount cleanup below (which runs once).
	const transportRef = useRef(transport);
	transportRef.current = transport;

	useEffect(() => {
		return () => {
			transportRef.current?.releaseFlow?.();
		};
	}, []);

	const clearError = useCallback(() => {
		setError(null);
		transportContext?.clearError?.();
	}, [transportContext]);

	const vcEntityListRef = useRef(vcEntityList);
	const credentialsReadyResolvers = useRef<((list: ExtendedVcEntity[]) => void)[]>([]);
	const verifierAudienceRef = useRef<string>('');
	// Set only by the engine-orchestrated flow, so a DC API no-match never reports to a stale engine flow.
	const noMatchPendingRef = useRef(false);

	useEffect(() => {
		vcEntityListRef.current = vcEntityList;
		if (vcEntityList != null && credentialsReadyResolvers.current.length > 0) {
			for (const resolve of credentialsReadyResolvers.current) {
				resolve(vcEntityList);
			}
			credentialsReadyResolvers.current = [];
		}
	}, [vcEntityList]);

	/**
	 * Wait for credentials to be loaded before proceeding with flow steps that require them
	 */
	const waitForCredentials = useCallback((): Promise<ExtendedVcEntity[]> => {
		const current = vcEntityListRef.current;
		if (current != null) {
			return Promise.resolve(current);
		}
		return new Promise((resolve) => {
			credentialsReadyResolvers.current.push(resolve);
		});
	}, []);

	const reportNoMatchingCredentials = useCallback(async (): Promise<string | undefined> => {
		if (!noMatchPendingRef.current) {
			return undefined;
		}
		noMatchPendingRef.current = false;

		if (transportType !== 'websocket' || !transport?.reportNoMatchingCredentials) {
			return undefined;
		}

		const result = await transport.reportNoMatchingCredentials();
		if (result?.error?.code !== 'NO_MATCHING_CREDENTIALS') {
			return undefined;
		}

		const redirectUri = result.error.details?.redirect_uri;
		return typeof redirectUri === 'string' ? redirectUri : undefined;
	}, [transport, transportType]);

	const reportError = useCallback((error: Error) => {
		onError?.(error, { reportNoMatchingCredentials });
	}, [onError, reportNoMatchingCredentials]);

	/**
	 * Handle authorization request using the appropriate transport
	 */
	const handleAuthorizationRequest = useCallback(async (
		authorizationRequestUrl: URL
	): Promise<OID4VPFlowResult> => {
		setIsLoading(true);
		setError(null);

		try {
			// WebSocket transport: delegate to backend
			if (transportType === 'websocket' && transport) {
				const unsubscribeProgress = onProgress
					? transport.onProgress(onProgress)
					: () => {};
				const unsubscribeError = onError
					? transport.onError(reportError)
					: () => {};

				try {
					const requestUriRef = authorizationRequestUrl.searchParams.get('request_uri');
					const clientId = authorizationRequestUrl.searchParams.get('client_id');
					verifierAudienceRef.current = clientId ?? '';
					const result = await transport.startOID4VPFlow({
						requestUriRef,
						clientId,
					});

					if (!result.success) {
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

			// No transport available
			throw new OIDFlowError({ code: 'NO_TRANSPORT', message: 'No transport available for verifiable presentation' });

		} catch (err) {
			const error = err instanceof OIDFlowError ? err : new OIDFlowError({ code: 'FLOW_ERROR', message: err instanceof Error ? err.message : String(err) });
			setError(error);
			reportError(error);
			return {
				success: false,
				error: {
					code: error.code,
					message: error.message,
				},
			};
		} finally {
			setIsLoading(false);
		}
	}, [transportType, transport, onProgress, onError, reportError]);

	/**
	 * Handle credential selection by showing the configured UI and returning the user's selection
	 */
	const handleCredentialSelection = useCallback(async (
		verifierInfo: OID4VPVerifierInfo,
		dcqlQuery?: DcqlQuery.Input,
		preMatchedCredentials?: Map<string, { credentials: number[]; requestedFields: Array<{ name?: string; path?: string[] }> }>,
		/**
		 * The verifier's `client_metadata`, which a `zkp_req` query needs: it
		 * names the proof backends and systems the verifier accepts, and the
		 * presenter reads them to choose a pair.
		 */
		clientMetadata?: Record<string, unknown>,
	): Promise<OID4VPFlowResult> => {
		setIsLoading(true);
		setError(null);

		try {
			if (!options.onCredentialSelection) throw new OIDFlowError({
				code: 'NO_CREDENTIAL_SELECTION_POPUP',
				message: 'No credential selection popup configured'
			});

			const credentials = await waitForCredentials();

			// TODO: Remove preMatchedCredentials once http_proxy flow fully migrated to use
			// matchCredentials in the hook instead of backend matching in wallet-common
			let conformantCredentialsMap: ConformantCredentials = new Map();

			if (preMatchedCredentials) {
				conformantCredentialsMap = new Map(preMatchedCredentials);
			} else if (dcqlQuery) {
				// The `dcql` library parses neither `_req` nor `_req_sets`, so a
				// `zkp_req` credential query is matched separately - through the
				// presenter, which is the only reader of `zkp_req` the wallet
				// has - and the ordinary queries go to the library without it.
				const ordinary = withoutZkpReqQueries(dcqlQuery);
				const matchResult = ordinary.credentials.length > 0
					? matchCredentials(credentials, ordinary)
					: { matches: [] } as CredentialsMatchedResult;

				const zkp = await matchZkpReq(dcqlQuery, credentials, clientMetadata, zkpService);
				const matches = [...matchResult.matches, ...zkp.matches];

				if (matches.length === 0) {
					noMatchPendingRef.current = true;
					throw noMatchError(withZkpRefusals(matchResult, zkp.refusals));
				}

				conformantCredentialsMap = new Map(buildConformantCredentialsMap(
					matches,
					dcqlQuery,
				));
			} else {
				throw new OIDFlowError({ code: 'NO_DCQL_QUERY_OR_PREMATCHED_CREDENTIALS', message: 'No dcqlQuery or preMatchedCredentials provided' });
			}

			if (conformantCredentialsMap.size === 0) {
				throw new OIDFlowError({ code: 'INSUFFICIENT_CREDENTIALS', message: 'No credentials available for selection' });
			}

			// Show popup → user picks descriptorId → batchId
			const selectionMap = await options.onCredentialSelection(
				verifierInfo,
				dcqlQuery,
				conformantCredentialsMap,
			);

			// Convert to OID4VPSelectedCredential[]
			const selected: OID4VPSelectedCredential[] = [];
			for (const [descriptorId, batchId] of selectionMap.entries()) {
				// Pick least-used instance for unlinkability
				const walletState = keystore?.getCalculatedWalletState();
				if (!walletState) throw new OIDFlowError({ code: 'WALLET_STATE_UNAVAILABLE', message: 'Wallet state not available' });

				const instance = await getLeastUsedCredentialInstance(batchId, credentials, walletState);
				if (!instance) continue;

				// A `zkp_req` query discloses nothing, so it carries no claims to
				// select; what the proof needs instead is the query itself, the
				// verifier's metadata and the seed the issuer delivered with
				// this credential. The channel's half is settled at signing.
				const zkpSelection = zkpSelectionFor({
					dcqlQuery,
					descriptorId,
					metadata: instance.metadata,
					clientMetadata,
				});

				selected.push({
					batchId,
					credentialQueryId: descriptorId,
					walletCredentialRef: String(instance.credentialId),
					credentialRaw: instance.data,
					holderKeyKid: instance.kid,
					disclosedClaims: dcqlQuery
						? dcqlQuery.credentials.find(c => c.id === descriptorId)?.claims?.flatMap(c => c.path ? [c.path] : []) ?? []
						: preMatchedCredentials?.get(descriptorId)?.requestedFields?.flatMap(f => f.path ? [f.path] : []) ?? [],
					...zkpSelection,
				});
			}

			return {
				success: true,
				selectedCredentials: selected,
			};
		} catch (err) {
			if (err instanceof OIDFlowError && err.code === 'USER_CANCELLED') {
				transport?.releaseFlow?.();
				return {
					success: false,
					error: {
						code: 'USER_CANCELLED',
						message: 'User cancelled',
					},
				};
			}

			const error = err instanceof OIDFlowError
				? err
				: new OIDFlowError({
						code: 'SELECTION_ERROR',
						message: err instanceof Error ? err.message : String(err),
					});

			setError(error);
			reportError(error);
			return {
				success: false,
				error: {
					code: error.code,
					message: error.message,
					...(error.details ? { details: error.details } : {}),
				},
			};
		} finally {
			setIsLoading(false);
		}
	}, [
		keystore,
		options,
		waitForCredentials,
		reportError,
		transport,
		zkpService,
	]);

	/**
	 * Send authorization response with selected credentials
	 */
	const sendAuthorizationResponse = useCallback(async (
		selectedCredentials: OID4VPSelectedCredential[]
	): Promise<OID4VPFlowResult> => {
		setIsLoading(true);
		setError(null);

		try {
			// WebSocket transport: continue flow on backend
			if (transportType === 'websocket' && transport) {
				const unsubscribeProgress = onProgress
					? transport.onProgress(onProgress)
					: () => {};

				try {
					const result = await transport.startOID4VPFlow({
						selectedCredentials,
					});

					// Record presentation history for sigCount tracking
					if (keystore) {
						await recordPresentationHistory(keystore, api, selectedCredentials, verifierAudienceRef.current);
					}

					if (!result.success) {
						throw new OIDFlowError({
							code: result.error?.code || 'AUTHORIZATION_RESPONSE_FAILED',
							message: result.error?.message || 'Authorization response failed',
							details: result.error?.details,
						});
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

			throw new OIDFlowError({ code: 'NO_TRANSPORT_AVAILABLE', message: 'No transport available' });

		} catch (err) {
			const error = err instanceof OIDFlowError
				? err
				: new OIDFlowError({ code: 'RESPONSE_ERROR', message: err instanceof Error ? err.message : String(err) });
			setError(error);
			reportError(error);
			return {
				success: false,
				error: {
					code: error.code,
					message: error.message,
				},
			};
		} finally {
			setIsLoading(false);
		}
	}, [transportType, transport, onProgress, reportError, keystore, api]);

	/**
	 * Handle DC API request - parse URL, match credentials, store session
	 */
	const handleDCAPIRequest = useCallback(async (
		request: DCAPIRequest,
		selectedCredentialIDs: string[],
		verifiedOrigin: string
	): Promise<OID4VPFlowResult> => {
		setIsLoading(true);
		try {
			const clientIdForTrust = request.clientId ?? verifiedOrigin;
			const clientIdScheme = parseClientIdScheme(clientIdForTrust);

			const keyMaterial: KeyMaterial = request.isSigned
				? { type: request.keyMaterial.type, key: request.keyMaterial.value }
				: { type: 'resolution', key: [] }

			if (!request.isSigned) {
				logger.debug('Unsigned request, proceeding with resolution-based trust evaluation');
			}

			const trustResult = await transportContext?.trustEvaluators.evaluateVerifierTrust({
				clientIdScheme,
				keyMaterial,
			});

			if (!trustResult?.trusted) {
				throw new OIDFlowError({
					code: 'UNTRUSTED_VERIFIER',
					message: trustResult?.status ?? 'Verifier is not trusted',
				});
			}

			// We should filter the credentials based on the selectedCredentialIDs
			// if provided otherwise use all available credentials.
			const credentials = (await waitForCredentials())
				.filter(vc => selectedCredentialIDs.length === 0 || selectedCredentialIDs.includes(String(vc.batchId)));

			const matchResult = matchCredentials(credentials, request.dcqlQuery);

			if (matchResult.matches.length === 0) {
				throw noMatchError(matchResult);
			}

			// Build conformant credentials map
			const conformantCredentials = buildConformantCredentialsMap(
				matchResult.matches,
				request.dcqlQuery
			);

			return {
				success: true,
				conformantCredentials,
				dcqlQuery: request.dcqlQuery,
				verifierInfo: {
					name: trustResult?.name ?? verifiedOrigin,
					purpose: String(request.dcqlQuery.credential_sets?.[0]?.purpose ?? ''),
					domain: clientIdScheme.identifier,
					trustStatus: trustResult?.status,
					trusted: trustResult?.trusted ?? false,
					logo: trustResult?.logo,
				},
			};
		} catch (err) {
			const error = err instanceof OIDFlowError
				? err
				: new OIDFlowError({ code: 'FLOW_ERROR', message: err instanceof Error ? err.message : String(err) });
			setError(error);
			reportError(error);
			return {
				success: false,
				error: {
					code: error.code,
					message: error.message,
					...(error.details ? { details: error.details } : {}),
				},
			};
		} finally {
			setIsLoading(false);
		}
	}, [waitForCredentials, reportError, transportContext?.trustEvaluators]);

	/**
	 * Send DC API response - sign, record history, send via session
	 */
	const sendDCAPIResponse = useCallback(async (
		session: DCAPISession,
		selectedCredentials: OID4VPSelectedCredential[]
	): Promise<OID4VPFlowResult> => {
		setIsLoading(true);
		setError(null);

		try {
			// DC API audience format per OpenID4VP spec
			const audience = `origin:${session.verifiedOrigin}`;

			const signResponse = await signPresentation({
				audience,
				nonce: session.request.nonce,
				origin: session.verifiedOrigin,
				verifierJwkThumbprint: await session.verifierJwkThumbprint(),
				credentialsToInclude: selectedCredentials.map(c => ({
					credentialId: c.walletCredentialRef,
					credentialQueryId: c.credentialQueryId,
					disclosedClaims: c.disclosedClaims,
					credentialRaw: c.credentialRaw,
				})),
			});

			if (keystore) {
				await recordPresentationHistory(keystore, api, selectedCredentials, audience);
			}

			if (!signResponse.vpToken) {
				throw new OIDFlowError({ code: 'SIGNING_FAILED', message: 'Failed to generate VP token' });
			}

			await session.sendResponse(JSON.parse(signResponse.vpToken));
			return { success: true };
		} catch (err) {
			const error = err instanceof OIDFlowError
				? err
				: new OIDFlowError({ code: 'RESPONSE_ERROR', message: err instanceof Error ? err.message : String(err) });
			setError(error);
			reportError(error);
			return {
				success: false,
				error: { code: error.code, message: error.message },
			};
		} finally {
			setIsLoading(false);
		}
	}, [signPresentation, keystore, api, reportError]);

	return {
		handleAuthorizationRequest,
		handleCredentialSelection,
		sendAuthorizationResponse,
		transportType,
		isLoading,
		error,
		clearError,
		handleDCAPIRequest,
		sendDCAPIResponse,
	};
}

export default useOID4VPFlow;


/**
 * The `zkp_req` matches, or the reason there are none. Without a presenter
 * there is nothing to match for - nothing could prove the answer - and every
 * such query is refused by name rather than disappearing from the result.
 */
async function matchZkpReq(
	dcqlQuery: DcqlQuery.Input,
	credentials: ExtendedVcEntity[],
	clientMetadata: Record<string, unknown> | undefined,
	zkpService: ZkpService | null,
): Promise<{ matches: Array<{ input_descriptor_id: string; credential_id: string }>; refusals: ZkpReqMatchRefusal[] }> {
	const queries = zkpReqQueriesOf(dcqlQuery);
	if (queries.length === 0) return { matches: [], refusals: [] };

	if (!zkpService) {
		return {
			matches: [],
			refusals: queries.map(({ queryId }) => ({ queryId, code: 'no_presenter' })),
		};
	}

	return matchZkpReqCredentials({
		dcqlQuery,
		credentials,
		clientMetadata: clientMetadata ?? null,
		review: (query, metadata) => zkpService.review(query, metadata),
		credentialUsable: (credential) => zkpService.credentialUsable(credential),
	});
}

function noMatchError({ code, no_match_reason, missing_types }: CredentialsMatchedResult): OIDFlowError {
	return new OIDFlowError({
		code: code ?? 'NO_MATCHING_CREDENTIALS',
		message: no_match_reason || 'No matching credentials',
		...(missing_types ? { details: { missing_types } } : {}),
	});
}

/**
 * Build conformant credentials map from DCQL matches
 */
function buildConformantCredentialsMap(
	matches: Array<{ input_descriptor_id: string; credential_id: string }>,
	dcqlQuery: DcqlQuery.Input
): Map<string, { credentials: number[]; requestedFields: Array<{ name?: string; path?: string[] }> }> {
	const result = new Map<string, {
		credentials: number[];
		requestedFields: Array<{ name?: string; path?: string[] }>
	}>();

	for (const match of matches) {
		if (!result.has(match.input_descriptor_id)) {
			const credDef = dcqlQuery.credentials.find(c => c.id === match.input_descriptor_id);
			result.set(match.input_descriptor_id, {
				credentials: [],
				requestedFields: (credDef?.claims ?? []).map(c => ({
					name: c.path?.[c.path.length - 1],
					path: c.path,
				})),
			});
		}
		result.get(match.input_descriptor_id).credentials.push(Number.parseInt(match.credential_id));
	}

	return result;
}

/**
 * Record presentation history for sigCount tracking
 */
async function recordPresentationHistory(
	keystore: LocalStorageKeystore,
	api: BackendApi,
	selectedCredentials: OID4VPSelectedCredential[],
	audience: string
): Promise<void> {
	const transactionId = crypto.getRandomValues(new Uint32Array(1))[0];
	const presentations = await Promise.all(selectedCredentials.map(async (cred) => ({
		transactionId,
		data: await applySelectiveDisclosure(cred.credentialRaw, cred.disclosedClaims ?? []),
		usedCredentialIds: [Number.parseInt(cred.walletCredentialRef)],
		audience,
	})));
	const [, newPrivateData, keystoreCommit] = await keystore.addPresentations(presentations);
	await api.updatePrivateData(newPrivateData);
	await keystoreCommit();
}
