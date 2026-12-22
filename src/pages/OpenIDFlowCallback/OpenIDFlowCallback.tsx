import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Navigate, useLocation, useNavigate } from 'react-router';
import { useTranslation } from 'react-i18next';
import { jsonToLog, logger } from '@/logger';
import { OIDFlowError } from '@/lib/openid-flow/errors';
import { translateOIDFlowError } from '@/lib/openid-flow/utils/translateOIDFlowError';
import { OIDFlowCallbackURL } from '@/lib/openid-flow/types/OIDFlowTypes';
import useErrorDialog from '@/hooks/useErrorDialog';
import useOID4VCIFlow, { OID4VCI_FLOW_LOCK } from '@/hooks/useOID4VCIFlow';
import useOID4VPFlow from '@/hooks/useOID4VPFlow';
import { useTxCodeInput } from '@/context/TxCodeInputContext';
import { TxCodeInputPopup } from '@/components/Popups/TxCodeInputPopup';
import Spinner from '@/components/Shared/Spinner';
import { useTenant } from '@/context/TenantContext';
import { parseOIDFlowCallbackUrl } from '@/lib/openid-flow/utils/oidFlowCallbackUrl';
import IssuanceWarningPopup from '@/components/Popups/IssuanceWarningPopup';
import { sanitizeRedirectUrl } from '@/lib/utils/sanitizeRedirectUrl';
import { withLockOrSteal } from '@/lib/utils/lock';
import { PresentCredentialsFlow } from '@/components/flows/PresentCredentialsFlow';
import { useStatusContext } from '@/hooks/useStatusContext';

type OpenIDFlowCallbackProps = {
	callbackUrl: OIDFlowCallbackURL;
}

type OpenIDFlowCallbackHandler = React.FC<OpenIDFlowCallbackProps>;

// The user is waiting, so a background refresh only gets this long to finish.
const FLOW_LOCK_TIMEOUT = 5_000;

/**
 * OpenIDFlowCallback - Transient page that processes OID4VCI/OID4VP callback URLs.
 *
 * Only the issuance callback opens a WebSocket. Presentations use wallet-core.
 */
const OpenIDFlowCallback: React.FC = () => {
	const location = useLocation();
	const callbackUrl = useMemo(() => parseOIDFlowCallbackUrl(new URL(window.location.href), location.state), [location.state]);

	return <OpenIDFlowRouter callbackUrl={callbackUrl} />;
};

/**
 * Based on the callback url, route to the appropriate flow handler component.
 * The handler components are responsible for executing the protocol flow,
 * handling errors, and navigating home on completion.
 */
const OpenIDFlowRouter: OpenIDFlowCallbackHandler = ({ callbackUrl }) => {
	const { buildPath } = useTenant();

	const resolved = useMemo(() => {
		switch (callbackUrl.protocol) {
			case 'oid4vci':
				return { handler: OpenID4VCIFlow };
			case 'oid4vp':
				return { handler: OpenID4VPFlow };
			case 'unknown':
				return { handler: OpenIDUnknownFlow };
			default:
				return null
		}
	}, [callbackUrl]);

	if (resolved && 'handler' in resolved) {
		const Handler = resolved.handler;
		return <Handler callbackUrl={callbackUrl} />;
	}

	// If no handler found, we assume the user isn't meant to be here,
	// and redirect to home.
	return <Navigate to={buildPath()} />;
}

/**
 * OpenID4VCIFlow - Handles OID4VCI credential offer and authorization code callbacks.
 */
const OpenID4VCIFlow: OpenIDFlowCallbackHandler = ({ callbackUrl }) => {
	const { blockUpdates } = useStatusContext();
	const { displayError } = useErrorDialog();
	const { t } = useTranslation();
	const {
		requestTxCode,
		state: txCodeState,
		handleSubmit: handleTxCodeSubmit,
		handleCancel: handleTxCodeCancel,
	} = useTxCodeInput();
	const navigateHome = useNavigateHome();
	const [warningState, setWarningState] = useState<{ isOpen: boolean; warnings: Array<{ code: string }> }>({ isOpen: false, warnings: [] });
	const warningResolverRef = useRef<((proceed: boolean) => void) | null>(null);

	const handleError = useCallback(
		(err: Error) => {
			logger.error('Error in OID4VCI flow:', err);
			displayError({
				...translateOIDFlowError(t, err, 'vciFlowError'),
				onClose: () => navigateHome(),
			});
		},
		[displayError, navigateHome, t],
	);

	const handleIssuanceWarnings = useCallback(
		async (warnings: Array<{ code: string }>) => {
			logger.warn('Credential issuance warnings:', jsonToLog(warnings));

			return new Promise<boolean>((resolve) => {
				warningResolverRef.current = resolve;
				setWarningState({
					isOpen: true,
					warnings,
				});
			});
		},
		[],
	);

	const {
		handleCredentialOffer,
		requestWithPreAuthorization,
		handleAuthorizationResponse,
		handleReceivedCredentials,
		refreshCredential,
		reissueCredential,
		closeIssuance,
	} = useOID4VCIFlow({
		onError: handleError,
		onIssuanceWarnings: handleIssuanceWarnings,
	});

	const processCredentialOffer = async (url: URL) => {
		cleanupUrl();
		const offer = await handleCredentialOffer(url);
		// Selected status fields only: the result can carry decrypted credential metadata
		// (a delivered seed) and the credentials themselves, which must never be logged.
		logger.debug('Received credential offer:', {
			success: offer.success,
			credentialCount: offer.credentials?.length ?? 0,
			authorizationRequired: Boolean(offer.authorizationUrl),
			preAuthorized: Boolean(offer.preAuthorizedCode),
			txCodeRequired: Boolean(offer.txCode),
			errorCode: offer.error?.code,
		});

		if (offer.success && offer.credentials?.length) {
			await handleReceivedCredentials(
				offer.credentials,
				offer.credentialIssuerIdentifier,
				offer.selectedCredentialConfigurationId,
				offer.flowId,
				{
					dpopJwk: offer.dpopJwk,
					dpopKeyId: offer.dpopKeyId,
					refreshToken: offer.refreshToken,
				},
			);
		}

		if (offer.authorizationUrl) {
			window.location.href = sanitizeRedirectUrl(offer.authorizationUrl);
			return;
		}

		if (!offer.preAuthorizedCode) return;

		let txCodeInput: string | undefined;
		if (offer.txCode) {
			try {
				txCodeInput = await requestTxCode({
					description: offer.txCode.description ?? undefined,
					length: offer.txCode.length ?? undefined,
					inputMode:
						offer.txCode.inputMode === 'numeric' ? 'numeric' : 'text',
				});
			} catch {
				logger.info('User cancelled transaction code input');
				return;
			}
		}

		const preAuthResult = await requestWithPreAuthorization(
			offer.preAuthorizedCode,
			txCodeInput,
		);

		if (preAuthResult.success && preAuthResult.credentials?.length) {
			await handleReceivedCredentials(
				preAuthResult.credentials,
				preAuthResult.credentialIssuerIdentifier,
				preAuthResult.selectedCredentialConfigurationId,
				preAuthResult.flowId,
				{
					dpopJwk: preAuthResult.dpopJwk,
					dpopKeyId: preAuthResult.dpopKeyId,
					refreshToken: preAuthResult.refreshToken,
				},
			);
		}
	};

	const processAuthorizationCode = async (url: URL) => {
		const code = url.searchParams.get('code');
		const state = url.searchParams.get('state');
		const issValues = url.searchParams.getAll('iss');

		cleanupUrl();

		// RFC 9207: never pick one of several iss values, even identical ones.
		if (issValues.length > 1) {
			throw new OIDFlowError({
				code: 'DUPLICATE_ISS',
				message: 'Authorization response contains more than one iss parameter',
			});
		}

		const result = await handleAuthorizationResponse(code, state, issValues[0]);

		if (result.success && result.credentials?.length) {
			await handleReceivedCredentials(
				result.credentials,
				result.credentialIssuerIdentifier,
				result.selectedCredentialConfigurationId,
				result.flowId,
				{
					dpopJwk: result.dpopJwk,
					dpopKeyId: result.dpopKeyId,
					refreshToken: result.refreshToken,
				},
				result.replacesBatchId,
			);
		}
	};

	const processReissue = async (batchId: number) => {
		// Also clears the router state, so a reload does not renew again.
		cleanupUrl();

		const refreshed = await refreshCredential(batchId);

		if (refreshed.success && refreshed.credentials?.length) {
			await handleReceivedCredentials(
				refreshed.credentials,
				refreshed.credentialIssuerIdentifier,
				refreshed.selectedCredentialConfigurationId,
				refreshed.flowId,
				{
					dpopJwk: refreshed.dpopJwk,
					dpopKeyId: refreshed.dpopKeyId,
					refreshToken: refreshed.refreshToken,
				},
				batchId,
			);
			return;
		}

		const code = refreshed.error?.code;
		if (code !== 'REFRESH_NOT_POSSIBLE' && code !== 'TOKEN_ERROR') {
			return;
		}

		const reissued = await reissueCredential(batchId);

		if (reissued.authorizationUrl) {
			window.location.href = sanitizeRedirectUrl(reissued.authorizationUrl);
		}
	};

	const handleWarningConfirm = useCallback(() => {
		warningResolverRef.current?.(true);
		warningResolverRef.current = null;
		setWarningState({ isOpen: false, warnings: [] });
	}, []);

	const handleWarningCancel = useCallback(() => {
		warningResolverRef.current?.(false);
		warningResolverRef.current = null;
		setWarningState({ isOpen: false, warnings: [] });
	}, []);

	useEffect(() => {
		if (callbackUrl.protocol !== 'oid4vci') return;

		const release = blockUpdates('oid4vci-flow');

		let cancelled = false;
		queueMicrotask(async () => {
			if (cancelled) return;
			try {
				await withLockOrSteal(OID4VCI_FLOW_LOCK, async () => {
					if (cancelled) return;
					switch (callbackUrl.type) {
						case 'credential_offer':
							await processCredentialOffer(callbackUrl.url);
							break;
						case 'authorization_code':
							await processAuthorizationCode(callbackUrl.url);
							break;
						case 'reissue':
							await processReissue(callbackUrl.batchId);
							break;
						default:
							throw new OIDFlowError({
								code: 'UNSUPPORTED_CALLBACK',
								message: 'Unsupported callback type',
							});
					}
				}, { timeout: FLOW_LOCK_TIMEOUT });

				if (!cancelled) navigateHome();
			} catch (error) {
				if (cancelled) return;
				logger.error('Error in OID4VCI flow:', error);
				displayError({
					...translateOIDFlowError(t, error, 'vciFlowError'),
					onClose: () => navigateHome(),
				});
			} finally {
				closeIssuance();
				release();
			}
		});

		return () => {
			cancelled = true;
			// Settle pending prompts so leaving the page also releases the issuance lock.
			handleTxCodeCancel();
			warningResolverRef.current?.(false);
			release();
		};

		// Run once per callback. The microtask skips StrictMode's discarded mount.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	return (
		<>
			<Spinner />
			<IssuanceWarningPopup
				isOpen={warningState.isOpen}
				warnings={warningState.warnings}
				onConfirm={handleWarningConfirm}
				onCancel={handleWarningCancel}
			/>
			<TxCodeInputPopup
				isOpen={txCodeState.isOpen}
				txCodeConfig={txCodeState.config}
				onSubmit={handleTxCodeSubmit}
				onCancel={handleTxCodeCancel}
			/>
		</>
	);
};

/**
 * OpenID4VPFlow - Handles OID4VP presentation request callbacks.
 */
const OpenID4VPFlow: OpenIDFlowCallbackHandler = ({ callbackUrl }) => {
	const navigateHome = useNavigateHome();
	const view = useOID4VPFlow(callbackUrl, navigateHome);
	return <PresentCredentialsFlow view={view} />;
};

/**
 * OpenIDUnknownFlow - Handles unsupported or error callbacks by showing an error message.
 */
const OpenIDUnknownFlow: OpenIDFlowCallbackHandler = ({ callbackUrl }) => {
	const { displayError } = useErrorDialog();
	const { t } = useTranslation();
	const navigateHome = useNavigateHome();

	useEffect(
		() => {
			if (callbackUrl.type === 'authorization_error') {
				const error = callbackUrl.url.searchParams.get('error');
				const desc = callbackUrl.url.searchParams.get('error_description');

				logger.error('Authorization error in OpenID flow callback:', error, desc);
				displayError({
					title: error
						? `${t('openIdCallback.authorizationError.title')}: ${error}`
						: t('openIdCallback.authorizationError.title'),
					description: desc ?? '',
					onClose: () => navigateHome(),
				});
				return;
			}

			logger.error('Unsupported OpenID flow callback received:', callbackUrl.url.href);
			displayError({
				title: t('openIdCallback.unsupportedCallback.title'),
				description: t('openIdCallback.unsupportedCallback.description'),
				onClose: () => navigateHome(),
			});
		},
		// Only run once on mount. The callbackUrl is stable for the lifetime of this component, and re-running would cause duplicate error popups.
		// eslint-disable-next-line react-hooks/exhaustive-deps
		[]
	);

	return <></>;
}

const useNavigateHome = () => {
	const navigate = useNavigate();
	const { buildPath } = useTenant();

	return useCallback(() => {
		navigate(buildPath());
	}, [navigate, buildPath]);
};

function cleanupUrl() {
	window.history.replaceState({}, '', window.location.origin + window.location.pathname);
}

export default OpenIDFlowCallback;
