import { useContext, useEffect, useRef } from 'react';
import { useIssuanceTransport } from './useIssuanceTransport';
import { CredentialOfferSchema, VerifiableCredentialFormat } from 'wallet-common';
import type { ParsingEngineI } from 'wallet-common';
import type { OID4VCIFlowParams, OID4VCIFlowResult } from '@/lib/openid-flow/types/OID4VCITypes';
import { DISPLAY_ISSUANCE_WARNINGS, OPENID4VCI_REDIRECT_URI } from '@/config';
import SessionContext from '@/context/SessionContext';
import { notify } from '@/context/notifier';
import { deriveHolderKidFromCredential } from '@/lib/verifiable-credentials';
import CredentialsContext from '@/context/CredentialsContext';
import { logger } from '@/logger';
import { dispatchCredentialNotifications } from '@/lib/openid-flow/utils/credentialNotifications';
import { OIDFlowError } from '@/lib/openid-flow/errors';
import { SerializedClientAuthMaterial } from '@/lib/openid-flow/OIDFlowClientAuthMaterial';

interface UseOID4VCIFlowOptions {
	onError?: (error: Error) => void;
	onIssuanceWarnings?: (warnings: Array<{ code: string }>) => Promise<boolean>;
}

export function useOID4VCIFlow({ onError, onIssuanceWarnings }: UseOID4VCIFlowOptions = {}) {
	const { credentialEngine } = useContext(CredentialsContext);
	const { api, keystore, oidFlowClientAuthMaterialManager } = useContext(SessionContext);
	const transport = useIssuanceTransport();
	const active = useRef(transport);

	useEffect(() => {
		active.current = transport;
		return () => {
			active.current = undefined;
			transport?.releaseFlow();
		};
	}, [transport]);

	function assertNotAborted() {
		if (!transport || active.current !== transport) throw new Error('Issuance session ended');
	}

	function failure(code: string, cause: unknown): OID4VCIFlowResult {
		if (active.current !== transport) {
			return { success: false, error: { code: 'ABORTED', message: 'Flow cancelled' } };
		}
		transport?.releaseFlow();
		const error = cause instanceof Error ? cause : new Error(String(cause));
		onError?.(error);
		return { success: false, error: { code, message: error.message } };
	}

	async function issue(code: string, parameters: () => OID4VCIFlowParams): Promise<OID4VCIFlowResult> {
		try {
			if (!transport) throw new Error('No transport available for credential issuance');
			assertNotAborted();
			await transport.connect();
			assertNotAborted();
			const result = await transport.startOID4VCIFlow(parameters());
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
					timestamp: Date.now(),
				});
			}
			return result;
		} catch (err) {
			return failure(code, err);
		}
	}

	function handleCredentialOffer(url: URL) {
		return issue('FLOW_ERROR', () => {
			const credentialOfferUri = url.searchParams.get('credential_offer_uri') || undefined;
			const credentialOffer = url.searchParams.get('credential_offer') || undefined;
			if (!!credentialOfferUri === !!credentialOffer) throw new Error('Expected exactly one credential offer');
			if (credentialOffer) CredentialOfferSchema.parse(JSON.parse(credentialOffer));
			return { credentialOfferUri, credentialOffer, redirectUri: OPENID4VCI_REDIRECT_URI };
		});
	}

	function handleAuthorizationResponse(authCode: string, state?: string, iss?: string) {
		return issue('AUTH_RESPONSE_ERROR', () => {
			const stored = loadAndClearPendingFlow();
			if (!stored || state !== stored.state) throw new Error('State mismatch in authorization response');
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
	}

	function requestWithPreAuthorization(preAuthorizedCode: string, txCodeInput?: string) {
		return issue('PREAUTH_ERROR', () => ({ preAuthorizedCode, txCodeInput }));
	}

	/**
	 * Handle received credentials: validate, store in wallet, and notify.
	 */
	async function handleReceivedCredentials(
		credentials: OID4VCIFlowResult['credentials'],
		credentialIssuerIdentifier?: OID4VCIFlowResult['credentialIssuerIdentifier'],
		credentialConfigurationId?: OID4VCIFlowResult['selectedCredentialConfigurationId'],
		flowId?: OID4VCIFlowResult['flowId'],
	): Promise<OID4VCIFlowResult> {
		const credentialIssuer = credentialIssuerIdentifier ?? '';

		try {
			if (!credentials || credentials.length === 0) throw new Error('No credentials to store');

			const batches = groupByConfiguration(credentials, credentialConfigurationId ?? '');
			const { credentialParsingEngine } = await credentialEngine;
			const batchIdBase = Date.now();
			const prepared = await Promise.all([...batches].map(([id, batch], index) =>
				prepareBatch(batch, {
					batchId: batchIdBase + index,
					credentialIssuer,
					credentialConfigurationId: id,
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
			const [, privateData, commit] = await keystore.addCredentials(credentialsToStore);

			assertNotAborted();
			await api.updatePrivateData(privateData);
			assertNotAborted();
			await commit();

			notify('newCredential');

			// OID4VCI §11: once credentials are stored, send credential_accepted.
			dispatchCredentialNotifications(transport, credentials, flowId);

			return { success: true };
		} catch (err) {
			return failure('STORE_ERROR', err);
		}
	}

	return {
		handleCredentialOffer,
		handleAuthorizationResponse,
		requestWithPreAuthorization,
		handleReceivedCredentials,
		transportReady: transport !== undefined,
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
 * All credentials of a batch are alike, so parsing one validates it.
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

	const parseResult = await parsingEngine.parse({
		rawCredential: credentialsToStore[0].data,
		credentialIssuer: {
			credentialIssuerIdentifier: credentialIssuer,
			credentialConfigurationId,
		},
	});
	if (parseResult.success === false) {
		throw new Error(`Credential parsing failed: ${parseResult.error}`);
	}

	return { credentialsToStore, warnings: parseResult.value.warnings ?? [] };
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
