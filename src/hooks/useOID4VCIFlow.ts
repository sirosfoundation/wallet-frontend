import { useContext, useEffect, useRef } from 'react';
import { z } from 'zod';
import { useIssuanceTransport } from './useIssuanceTransport';
import { CredentialOfferSchema, CredentialReusePolicySchema } from 'wallet-common';
import type { OID4VCIFlowParams, OID4VCIFlowResult } from '@/lib/openid-flow/types/OID4VCITypes';
import { DISPLAY_ISSUANCE_WARNINGS, OPENID4VCI_REDIRECT_URI } from '@/config';
import SessionContext from '@/context/SessionContext';
import { toast } from '@/context/toaster';
import { groupByConfiguration, prepareBatch } from '@/lib/verifiable-credentials/batch';
import CredentialsContext from '@/context/CredentialsContext';
import { logger } from '@/logger';
import { dispatchCredentialNotifications } from '@/lib/openid-flow/utils/credentialNotifications';
import { OIDFlowError } from '@/lib/openid-flow/errors';
import { SerializedClientAuthMaterial } from '@/lib/openid-flow/OIDFlowClientAuthMaterial';
import { WalletStateExtension } from '@/services/WalletStateSchema';
import { toNotificationEntry } from '@/services/extensions/notifications';
import { credentialChangedNotification } from '@/lib/notifications/producers/credential-changed';
import { generateRandomIdentifier } from '@/lib/utils/generateRandomIdentifier';
import { parseOID4VCIRefreshEntry, serializeOID4VCIRefreshEntry } from '@/services/extensions/oid4vci-refresh';
import { useOpenID4VCIHelper } from '@/lib/services/OpenID4VCIHelper';

// Held by every OID4VCI flow, so a background refresh never overlaps a page flow.
export const OID4VCI_FLOW_LOCK = 'oid4vci-flow';

const ConfigurationReusePolicySchema = z.object({
	credential_metadata: z.object({ credential_reuse_policy: CredentialReusePolicySchema }),
});

type ExtensionEntry = { namespace: string; key: string; value: string };

interface UseOID4VCIFlowOptions {
	onError?: (error: Error) => void;
	onIssuanceWarnings?: (warnings: Array<{ code: string }>) => Promise<boolean>;
}

export function useOID4VCIFlow({ onError, onIssuanceWarnings }: UseOID4VCIFlowOptions = {}) {
	const { credentialEngine } = useContext(CredentialsContext);
	const { api, keystore, oidFlowClientAuthMaterialManager } = useContext(SessionContext);
	const { getCredentialIssuerMetadata } = useOpenID4VCIHelper();
	const transport = useIssuanceTransport();
	const active = useRef<typeof transport | undefined>(transport);

	useEffect(() => {
		active.current = transport;
		return () => {
			active.current = undefined;
			transport.socket?.releaseFlow();
			transport.close();
		};
	}, [transport]);

	function assertNotAborted(signal?: AbortSignal) {
		signal?.throwIfAborted();
		if (active.current !== transport) throw new Error('Issuance session ended');
	}

	function failure(code: string, cause: unknown, signal?: AbortSignal): OID4VCIFlowResult {
		if (signal?.aborted || active.current !== transport) {
			return { success: false, error: { code: 'ABORTED', message: 'Flow cancelled' } };
		}
		transport.socket?.releaseFlow();
		const error = cause instanceof Error ? cause : new Error(typeof cause === 'string' ? cause : code);
		onError?.(error);
		return { success: false, error: { code, message: error.message } };
	}

	async function issue(code: string, parameters: () => OID4VCIFlowParams, replacesBatchId?: number): Promise<OID4VCIFlowResult> {
		try {
			assertNotAborted();
			const socket = await transport.connect();
			assertNotAborted();
			const result = await socket.startOID4VCIFlow(parameters());
			assertNotAborted();
			if (!result.success && result.error) throw new OIDFlowError(result.error);

			if (result.authorizationUrl && result.authorizationContext) {
				// The token leg must present the same client-held key and attestation as PAR.
				const clientAuthKey = await oidFlowClientAuthMaterialManager.exportAuthMaterial();
				assertNotAborted();
				savePendingFlow({
					flowId: result.transactionId,
					codeVerifier: result.codeVerifier,
					state: result.issuerState,
					authorizationContext: result.authorizationContext,
					credentialOffer: result.credentialOffer ? JSON.stringify(result.credentialOffer) : undefined,
					clientAuthKey,
					replacesBatchId,
					timestamp: Date.now(),
				});
			}
			return result;
		} catch (err) {
			return failure(code, err);
		}
	}

	function handleCredentialOffer(url: URL, replacesBatchId?: number) {
		return issue('FLOW_ERROR', () => {
			const credentialOfferUri = url.searchParams.get('credential_offer_uri') || undefined;
			const credentialOffer = url.searchParams.get('credential_offer') || undefined;
			if (!!credentialOfferUri === !!credentialOffer) throw new Error('Expected exactly one credential offer');
			if (credentialOffer) CredentialOfferSchema.parse(JSON.parse(credentialOffer));
			return { credentialOfferUri, credentialOffer, redirectUri: OPENID4VCI_REDIRECT_URI };
		}, replacesBatchId);
	}

	async function handleAuthorizationResponse(authCode: string, state?: string, iss?: string) {
		let replacesBatchId: number | undefined;
		const result = await issue('AUTH_RESPONSE_ERROR', () => {
			const stored = loadAndClearPendingFlow();
			if (!stored || state !== stored.state) throw new Error('State mismatch in authorization response');
			replacesBatchId = stored.replacesBatchId;
			if (stored.clientAuthKey) oidFlowClientAuthMaterialManager.seedMaterial(stored.clientAuthKey);
			return {
				credentialOffer: stored.credentialOffer,
				authorizationCode: authCode,
				codeVerifier: stored.codeVerifier,
				state,
				authorizationResponseIssuer: iss,
				authorizationContext: stored.authorizationContext,
				redirectUri: OPENID4VCI_REDIRECT_URI,
			};
		});
		return { ...result, replacesBatchId };
	}

	async function requestWithPreAuthorization(preAuthorizedCode: string, txCodeInput?: string) {
		if (!transport.socket?.isConnected()) return failure('PREAUTH_ERROR', 'Issuance connection closed');
		return issue('PREAUTH_ERROR', () => ({ preAuthorizedCode, txCodeInput }));
	}

	/**
	 * One refresh-token entry per stored batch, or none when there is no refresh
	 * token or its DPoP key is no longer held, since renewal couldn't work then.
	 */
	async function buildRefreshExtensions(
		refresh: Pick<OID4VCIFlowResult, 'refreshToken' | 'dpopJwk' | 'dpopKeyId'>,
		credentialIssuer: string,
		plannedBatches: { batchId: number; configurationId: string }[],
	): Promise<ExtensionEntry[]> {
		const { refreshToken } = refresh;
		if (!refreshToken) return [];

		// Client-held key: only in memory, so store it with the token.
		const clientKey = refresh.dpopKeyId
			? await oidFlowClientAuthMaterialManager.exportAuthMaterial()
			: undefined;

		if (refresh.dpopKeyId && clientKey?.dpopKeyId !== refresh.dpopKeyId) {
			logger.warn('DPoP key for refresh token not found, renewal will not be possible');
			return [];
		}

		// Without metadata the reissuer falls back to its defaults.
		// @todo set a short timeout once HttpClient supports it (#422),
		// this must not hold up storing.
		const issuerMetadata = credentialIssuer
			? (await getCredentialIssuerMetadata(credentialIssuer, true))?.metadata
			: undefined;
		const dpopJwk = clientKey?.privateJwk ?? (refresh.dpopJwk && JSON.parse(refresh.dpopJwk));

		return plannedBatches.map(({ batchId, configurationId }) => {
			const reusePolicy = ConfigurationReusePolicySchema.safeParse(
				issuerMetadata?.credential_configurations_supported?.[configurationId],
			).data?.credential_metadata.credential_reuse_policy;

			logger.debug('Stored refresh token with batchId', batchId);

			return {
				namespace: WalletStateExtension.OID4VCI_REFRESH,
				key: String(batchId),
				value: serializeOID4VCIRefreshEntry({
					refreshToken,
					dpopJwk,
					credentialIssuerIdentifier: credentialIssuer,
					credentialConfigurationId: configurationId,
					reusePolicy,
				}),
			};
		});
	}

	/**
	 * Handle received credentials: validate, store in wallet, and notify.
	 */
	async function handleReceivedCredentials(
		credentials: OID4VCIFlowResult['credentials'],
		credentialIssuerIdentifier?: OID4VCIFlowResult['credentialIssuerIdentifier'],
		credentialConfigurationId?: OID4VCIFlowResult['selectedCredentialConfigurationId'],
		flowId?: OID4VCIFlowResult['flowId'],
		refresh?: Pick<OID4VCIFlowResult, 'refreshToken' | 'dpopJwk' | 'dpopKeyId'>,
		replacesBatchId?: number,
		signal?: AbortSignal,
	): Promise<OID4VCIFlowResult> {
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

			if (warnings.length > 0 && DISPLAY_ISSUANCE_WARNINGS && onIssuanceWarnings) {
				assertNotAborted(signal);
				const consent = await onIssuanceWarnings(warnings);
				if (!consent) throw new Error('User declined to store credential due to warnings');
			}

			assertNotAborted(signal);

			const extensions: ExtensionEntry[] = [];

			if (refresh) {
				extensions.push(...(await buildRefreshExtensions(refresh, credentialIssuer, plannedBatches)));
			}

			if (replacesBatchId !== undefined) {
				const notification = await credentialChangedNotification({
					oldCredential: keystore
						.getCalculatedWalletState()
						?.credentials.find((c) => c.batchId === replacesBatchId),
					newBatchId: plannedBatches[0].batchId,
					newCredential: {
						format: prepared[0].credentialsToStore[0].format,
						parsedCredential: prepared[0].parsedCredential,
					},
					parsingEngine: credentialParsingEngine,
				});

				if (notification) extensions.push(toNotificationEntry(notification));
			}

			assertNotAborted(signal);

			const [, privateData, commit] = await keystore.addCredentials(
				credentialsToStore,
				extensions,
				{ replacesBatchId },
			);

			assertNotAborted(signal);
			await api.updatePrivateData(privateData);
			assertNotAborted(signal);
			await commit();

			if (replacesBatchId === undefined) {
				toast('newCredential');
			}

			// OID4VCI §11: once credentials are stored, send credential_accepted.
			dispatchCredentialNotifications(transport.socket, credentials, flowId);

			return { success: true };
		} catch (err) {
			return failure('STORE_ERROR', err, signal);
		}
	}

	/**
	 * Renew a credential batch with its stored refresh token.
	 */
	async function refreshCredential(batchId: number, signal?: AbortSignal): Promise<OID4VCIFlowResult> {
		try {
			assertNotAborted(signal);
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

			signal?.addEventListener('abort', transport.close, { once: true });
			const socket = await transport.connect();
			assertNotAborted(signal);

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

			const result = await socket.startOID4VCIFlow({
				renewal: {
					refreshToken: entry.refreshToken,
					credentialIssuer: entry.credentialIssuerIdentifier,
					credentialConfigurationId: entry.credentialConfigurationId,
					dpopKeyId,
				},
				redirectUri: OPENID4VCI_REDIRECT_URI,
			});

			assertNotAborted(signal);

			// The backend reports any token endpoint rejection as TOKEN_ERROR (expired, revoked, ...).
			if (result.error?.code === 'TOKEN_ERROR') {
				oidFlowClientAuthMaterialManager.clear();
				return result;
			}

			if (!result.success && result.error) {
				throw new OIDFlowError(result.error);
			}

			// if no new refresh token is issued, the old one stays valid.
			// A rotated token stays bound to the same DPoP key (RFC 9449).
			return {
				...result,
				refreshToken: result.refreshToken ?? entry.refreshToken,
				dpopKeyId: result.dpopKeyId ?? dpopKeyId,
			};
		} catch (err) {
			transport.close();
			return failure(err instanceof OIDFlowError ? err.code : 'REFRESH_ERROR', err, signal);
		} finally {
			signal?.removeEventListener('abort', transport.close);
		}
	}

	/**
	 * Reissue a credential batch with a new authorization code flow.
	 */
	async function reissueCredential(batchId: number): Promise<OID4VCIFlowResult> {
		const credential = keystore.getCalculatedWalletState()?.credentials
			.find((c) => c.batchId === batchId);

		if (!credential?.credentialIssuerIdentifier || !credential.credentialConfigurationId) {
			const error = new OIDFlowError({
				code: 'REISSUANCE_NOT_POSSIBLE',
				message: 'Credential has no issuer or configuration to reissue from',
			});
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
	}

	return {
		handleCredentialOffer,
		handleAuthorizationResponse,
		requestWithPreAuthorization,
		handleReceivedCredentials,
		refreshCredential,
		reissueCredential,
		closeIssuance: transport.close,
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

export default useOID4VCIFlow;
