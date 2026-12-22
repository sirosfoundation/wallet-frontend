import { useContext, useEffect, useRef } from 'react';
import { WscdManagerClientContext } from '@/context/WscdManagerClientContext';
import { issue, prepareRemoteIssuance, saveIssuedCopies, type IssuanceServices } from '@/lib/wallet-core/issue';
import { authorizeInWindow } from '@/lib/wallet-core/authorization';
import { walletNetwork } from '@/lib/wallet-core/network';
import { useOIDFlowTransportSafe } from '@/context/OIDFlowTransportContext';
import { CredentialOfferSchema } from 'wallet-common';
import type { OID4VCIFlowParams, OID4VCIFlowResult } from '@/lib/openid-flow/types/OID4VCITypes';
import type { OIDFlowProgressEvent } from '@/lib/openid-flow/types/OIDFlowTypes';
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

type IssuanceStep =
	| { kind: 'offer'; url: URL }
	| { kind: 'authorization'; code: string; state?: string; issuer?: string }
	| { kind: 'preauthorized'; preAuthorizedCode: string; txCodeInput?: string };

const failureCodes = {
	offer: 'FLOW_ERROR',
	authorization: 'AUTH_RESPONSE_ERROR',
	preauthorized: 'PREAUTH_ERROR',
} as const;

/** Pin the deployment's chosen transport for one offer and its callbacks. */
export function useOID4VCIFlow(options: UseOID4VCIFlowOptions = {}) {
	const { onProgress, onError, onIssuanceWarnings, review, txCode, authorize } = options;

	const { credentialEngine } = useContext(CredentialsContext);
	const session = useContext(SessionContext);
	const { keystore, oidFlowClientAuthMaterialManager } = session;
	const current = useRef(session);
	current.current = session;
	const keys = useContext(WscdManagerClientContext)?.wscdManagerClient;
	const transportContext = useOIDFlowTransportSafe();

	const abortRef = useRef<AbortController>(new AbortController());

	const transportType = transportContext?.transportType ?? 'none';
	const transport = transportContext?.transport;
	const account = keystore?.isOpen() ? keystore.getUserHandleB64u() : null;
	const owner = useRef<string | null>(null);

	// Release the transport’s pending key material on unmount or account change.
	const transportRef = useRef(transport);
	transportRef.current = transport;

	useEffect(() => {
		const controller = new AbortController();
		abortRef.current = controller;
		return () => {
			controller.abort();
			transportRef.current?.releaseFlow?.();
		}
	}, [account]);

	function checkAccount(signal: AbortSignal) {
		signal.throwIfAborted();
		const store = current.current.keystore;
		if (!account || !store?.isOpen() || account !== store.getUserHandleB64u()) throw new Error('Wallet session ended');
	}

	async function issueLocally(url: URL, signal: AbortSignal): Promise<OID4VCIFlowResult> {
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
	}

	function remoteParams(step: IssuanceStep): OID4VCIFlowParams {
		switch (step.kind) {
			case 'offer': {
				const credentialOfferUri = step.url.searchParams.get('credential_offer_uri') || undefined;
				const credentialOffer = step.url.searchParams.get('credential_offer') || undefined;
				if (!!credentialOffer === !!credentialOfferUri) throw new Error('Expected exactly one credential offer');
				if (credentialOffer) CredentialOfferSchema.parse(JSON.parse(credentialOffer));
				return { credentialOfferUri, credentialOffer, redirectUri: OPENID4VCI_REDIRECT_URI };
			}
			case 'authorization': {
				const saved = loadAndClearPendingFlow();
				if (!saved || !step.state || step.state !== saved.state || account !== saved.account) {
					throw new Error('Authorization response does not belong to this wallet session');
				}
				// PAR and token requests must use the same attestation and client key.
				if (saved.clientAuthKey) oidFlowClientAuthMaterialManager.seedMaterial(saved.clientAuthKey);
				return {
					credentialOffer: saved.credentialOffer,
					authorizationCode: step.code,
					codeVerifier: saved.codeVerifier,
					state: step.state,
					authorizationResponseIssuer: step.issuer,
					authorizationContext: saved.authorizationContext,
					redirectUri: OPENID4VCI_REDIRECT_URI,
				};
			}
			case 'preauthorized':
				return { preAuthorizedCode: step.preAuthorizedCode, txCodeInput: step.txCodeInput };
		}
	}

	async function run(step: IssuanceStep): Promise<OID4VCIFlowResult> {
		const signal = abortRef.current.signal;
		let unsubscribeProgress: (() => void) | undefined;
		let unsubscribeError: (() => void) | undefined;
		try {
			if (step.kind === 'offer' && transportType === 'direct') return await issueLocally(step.url, signal);
			if (transportType !== 'websocket' || !transport) throw new Error('No transport available');
			checkAccount(signal);
			const params = remoteParams(step);
			if (onProgress) unsubscribeProgress = transport.onProgress(onProgress);
			if (step.kind === 'offer' && onError) unsubscribeError = transport.onError(onError);

			const result = await transport.startOID4VCIFlow(params);
			checkAccount(signal);
			if (!result.success && result.error) throw new OIDFlowError(result.error);
			if (step.kind === 'offer' && result.authorizationUrl && result.authorizationContext) {
				const clientAuthKey = await oidFlowClientAuthMaterialManager.exportAuthMaterial();
				checkAccount(signal);
				if (!account || !result.issuerState) throw new Error('Missing authorization state');
				savePendingFlow({
					account, clientAuthKey, state: result.issuerState,
					codeVerifier: result.codeVerifier,
					authorizationContext: result.authorizationContext,
					credentialOffer: result.credentialOffer ? JSON.stringify(result.credentialOffer) : undefined,
					timestamp: Date.now(),
				});
			}
			return result;
		} catch (err) {
			// Unmount already released its flow. A second release could hit the next one.
			if (signal.aborted) return { success: false, error: { code: 'ABORTED', message: 'Flow cancelled' } };
			transport?.releaseFlow?.();
			const error = transportType === 'direct' ? new Error('Local credential issuance failed')
				: err instanceof Error ? err : new Error(String(err));
			onError?.(error);
			return { success: false, error: { code: failureCodes[step.kind], message: error.message } };
		} finally {
			unsubscribeProgress?.();
			unsubscribeError?.();
		}
	}

	async function handleReceivedCredentials(receipt: OID4VCIFlowResult): Promise<OID4VCIFlowResult> {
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
			onError?.(error);
			return { success: false, error: { code: 'STORE_ERROR', message: error.message } };
		}
	}

	return {
		ready: transportType !== 'direct' || (!!keys && !!account && (!owner.current || account === owner.current)),
		transportType,
		handleCredentialOffer: (url: URL) => run({ kind: 'offer', url }),
		handleAuthorizationResponse: (code: string, state?: string, issuer?: string) =>
			run({ kind: 'authorization', code, state, issuer }),
		requestWithPreAuthorization: (preAuthorizedCode: string, txCodeInput?: string) =>
			run({ kind: 'preauthorized', preAuthorizedCode, txCodeInput }),
		handleReceivedCredentials,
	};
}

const OID4VCI_PENDING_FLOW_KEY = 'oid4vci_pending_flow';

interface PendingOID4VCIFlow {
	account: string;
	codeVerifier?: string;
	state: string;
	authorizationContext: string;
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
