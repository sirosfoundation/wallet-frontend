import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Navigate, useLocation, useNavigate } from 'react-router';
import { useTranslation } from 'react-i18next';
import { jsonToLog, logger } from '@/logger';
import { OIDFlowError } from '@/lib/openid-flow/errors';
import { translateOIDFlowError } from '@/lib/openid-flow/utils/translateOIDFlowError';
import { OIDFlowCallbackURL, OIDFlowProgressEvent } from '@/lib/openid-flow/types/OIDFlowTypes';
import useErrorDialog from '@/hooks/useErrorDialog';
import useOID4VCIFlow, { OID4VCI_FLOW_LOCK } from '@/hooks/useOID4VCIFlow';
import OpenID4VPContext from '@/context/OpenID4VPContext';
import useOID4VPFlow, { type OID4VPErrorActions } from '@/hooks/useOID4VPFlow';
import { useTxCodeInput } from '@/context/TxCodeInputContext';
import { TxCodeInputPopup } from '@/components/Popups/TxCodeInputPopup';
import Spinner from '@/components/Shared/Spinner';
import { useOIDFlowTransport } from '@/context/OIDFlowTransportContext';
import { useTenant } from '@/context/TenantContext';
import { parseOIDFlowCallbackUrl } from '@/lib/openid-flow/utils/oidFlowCallbackUrl';
import IssuanceWarningPopup from '@/components/Popups/IssuanceWarningPopup';
import { DCAPISession } from '@/lib/openid-flow/platforms/dc-api';
import { sanitizeRedirectUrl } from '@/lib/utils/sanitizeRedirectUrl';
import { withLockOrSteal } from '@/lib/utils/lock';
import { ConformantCredentials, PresentCredentialsFlow, usePresentCredentialsFlow } from '@/components/flows/PresentCredentialsFlow';
import { DcqlQuery } from 'dcql';
import { OID4VPVerifierInfo } from '@/lib/openid-flow/types/OID4VPTypes';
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
 * Route: /cb/* (wrapped in <PrivateRoute>
 *
 * Renders a spinner while the flow runs, then navigates home on completion or error.
 * The effect fires once when transportReady becomes true (guarded by flowIsActive ref
 * to prevent double-invocation in StrictMode).
 *
 * Auth & sync:
 * - Authentication is enforced by PrivateRoute (see App.jsx) — unauthenticated users
 *   are redirected to login before this component mounts.
 * - Session sync is handled by UriHandlerProvider (see AppProvider.tsx), which wraps
 *   this component. The sync completes before transportReady settles in practice,
 *   but there is no explicit sync gate here. If sync timing becomes an issue,
 *   extract synced state from UriHandlerProvider into a shared context.
 */
const OpenIDFlowCallback: React.FC = () => {
	const location = useLocation();
	const { transportReady } = useOIDFlowTransport();
	/**
	 * Parse the callback URL on initial load to determine the flow type and relevant parameters.
	 */
	const callbackUrl: OIDFlowCallbackURL = useMemo(() => {
		const url = new URL(window.location.href);

		return parseOIDFlowCallbackUrl(url, location.state);
	}, [location.state]);

	if (!transportReady) return <Spinner />;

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
	const flowIsActive = useRef(false);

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

	const handleProgress = useCallback((event: OIDFlowProgressEvent) => {
		logger.debug('OID4VCI flow progress:', event);
	}, []);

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
	} = useOID4VCIFlow({
		onError: handleError,
		onProgress: handleProgress,
		onIssuanceWarnings: handleIssuanceWarnings,
	});

	const processCredentialOffer = async (url: URL) => {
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

		cleanupUrl();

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
		if (flowIsActive.current) return;
		flowIsActive.current = true;

		if (callbackUrl.protocol !== 'oid4vci') return;

		const release = blockUpdates('oid4vci-flow');

		(async () => {
			try {
				await withLockOrSteal(OID4VCI_FLOW_LOCK, async () => {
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

				navigateHome();
			} catch (error) {
				logger.error('Error in OID4VCI flow:', error);
				displayError({
					...translateOIDFlowError(t, error, 'vciFlowError'),
					onClose: () => navigateHome(),
				});
			} finally {
				release();
			}
		})();

		return () => {
			release();
		};

		// One-shot flow: runs once on mount, guarded by flowIsActive ref.
		// All deps are stable at mount time. Re-running would restart the protocol flow.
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
				onCancel={() => {
					handleTxCodeCancel();
					navigateHome();
				}}
			/>
		</>
	);
};

/**
 * OpenID4VPFlow - Handles OID4VP presentation request callbacks.
 */
const OpenID4VPFlow: OpenIDFlowCallbackHandler = ({ callbackUrl }) => {
	const { blockUpdates } = useStatusContext();
	const { displayError } = useErrorDialog();
	const { t } = useTranslation();
	const { showTransactionDataConsentPopup } = useContext(OpenID4VPContext);
	const navigateHome = useNavigateHome();
	const flowIsActive = useRef(false);
	const {
		view,
		displayRequestOverviewScreen,
		// displayProcessingScreen,
		displaySendingScreen,
		displayCompletedScreen,
		displayErrorScreen,
	} = usePresentCredentialsFlow();

	/**
	 * Handle errors thrown during OID4VP flows.
	 */
	const handleOID4VPError = useCallback((err: Error, actions?: OID4VPErrorActions) => {
		logger.error("Error in OID4VP flow:", err);
		const message = translateOIDFlowError(t, err, 'vpFlowError');
		if (!(err instanceof OIDFlowError)) {
			displayError(message);
			return;
		}

		// The engine report can take seconds,so
		// a second click must not race it to navigate.
		let closing = false;

		displayErrorScreen({
			...message,
			err,
			onClose: async () => {
				if (closing) return;
				closing = true;

				// Reported only now: OpenID4VP §15.1 wants user interaction before an error goes to the verifier.
				const detailsRedirectUri = err.details?.redirect_uri;
				const redirectUri = await actions?.reportNoMatchingCredentials()
					?? (typeof detailsRedirectUri === 'string' ? detailsRedirectUri : undefined);

				if (!redirectUri) {
					navigateHome();
					return;
				}

				try {
					window.location.href = sanitizeRedirectUrl(redirectUri);
				} catch (redirectError) {
					logger.error('Refusing verifier redirect:', redirectError);
					navigateHome();
				}
			},
		});
	}, [displayError, displayErrorScreen, navigateHome, t]);

	/**
	 * Handle OID4VP flow progress events.
	 * For now, just debug logging.
	 */
	const handleOID4VPProgress = useCallback((event: OIDFlowProgressEvent) => {
		logger.debug("OID4VP flow progress:", event);
	}, []);

	/**
	 * Handle credential selection during OID4VP flows by showing the configured UI and returning the user's selection.
	 */
	const handleOID4VPCredentialSelection = useCallback(async (
		verifierInfo: OID4VPVerifierInfo,
		dcqlQuery: DcqlQuery.Input,
		conformantCredentialsMap: ConformantCredentials
	) => {
		// Only log the count
		const conformantMatchCounts = Object.fromEntries(
			[...conformantCredentialsMap].map(([id, { credentials }]) => [id, credentials.length]),
		);
		logger.debug("Prompting for credential selection...", { conformantMatchCounts, verifierInfo, dcqlQuery });

		const selection = await displayRequestOverviewScreen(
			verifierInfo,
			dcqlQuery,
			conformantCredentialsMap,
		);

		logger.debug("User selection:", selection);

		return new Map(selection.map(({ queryId, batchId }) => [queryId, batchId])	);
	}, [displayRequestOverviewScreen]);

	const {
		handleAuthorizationRequest,
		handleCredentialSelection,
		sendAuthorizationResponse,
		handleDCAPIRequest,
		sendDCAPIResponse,
	} = useOID4VPFlow({
		onError: handleOID4VPError,
		onProgress: handleOID4VPProgress,
		onCredentialSelection: handleOID4VPCredentialSelection,
	});

	const processAuthorizationRequest = async (url: URL) => {
		const result = await handleAuthorizationRequest(url);

		cleanupUrl();

		if (!result?.success) {
			return;
		}

		logger.debug('Authorization request processed');

		if (result.transactionData?.length) {
			const consented = await showTransactionDataConsentPopup({
				title: 'Transaction Data',
				attestations: result.transactionData.map((td) => td.data),
			});

			if (!consented) return;
		}

		const credSelectResult = await handleCredentialSelection(
			result.verifierInfo,
			result.dcqlQuery,
			result.conformantCredentials,
		);

		if (!credSelectResult?.success) {
			if (credSelectResult?.error?.code === 'USER_CANCELLED') {
				navigateHome();
			}
			return;
		}

		displaySendingScreen();

		const sendResult = await sendAuthorizationResponse(
			credSelectResult.selectedCredentials,
		);
		logger.debug('Authorization response sent:', { success: sendResult.success });

		const redirectUri = 'redirectUri' in sendResult
			? sendResult.redirectUri
			: undefined;

		if (sendResult.success) {
			await displayCompletedScreen(
				{
					verifierName: result.verifierInfo.name,
				},
				!redirectUri ? navigateHome : undefined
			);
		}

		if (redirectUri) {
			window.location.href = sanitizeRedirectUrl(redirectUri);
		}
	};

	const processDcApiRequest = async (url: URL) => {
		const session = new DCAPISession(url);

		try {
			await session.initialize();
			cleanupUrl();

			const result = await handleDCAPIRequest(
				session.request,
				session.selectedCredentialIDs,
				session.verifiedOrigin,
			);

			if (!result?.success) {
				throw new OIDFlowError(result.error);
			}

			const credSelectResult = await handleCredentialSelection(
				result.verifierInfo,
				result.dcqlQuery,
				result.conformantCredentials,
			);

			if (!credSelectResult?.success) {
				if (credSelectResult?.error?.code === 'USER_CANCELLED') {
					session.sendErrorAndClose('user_cancelled');
					return;
				}
				throw new OIDFlowError(credSelectResult.error);
			}

			displaySendingScreen();

			const sendResult = await sendDCAPIResponse(
				session,
				credSelectResult.selectedCredentials
			);
			logger.debug('DC API response sent:', { success: sendResult.success });

			if (sendResult.success) {
				await displayCompletedScreen({
					verifierName: result.verifierInfo.name,
				});
			}

			session.close();
		} catch (err) {
			logger.error('Error processing DC API request:', err);

			displayErrorScreen({
				...translateOIDFlowError(t, err, 'vpFlowError'),
				err: err instanceof Error ? err : new Error(String(err)),
				onClose: () => {
					session.sendErrorAndClose('access_denied');
				},
			});
		}
	};

	useEffect(() => {
		if (flowIsActive.current) return;
		flowIsActive.current = true;

		if (callbackUrl.protocol !== 'oid4vp') return;

		const release = blockUpdates('oid4vp-flow');

		(async () => {
			try {
				switch (callbackUrl.type) {
					case 'presentation_request':
						await processAuthorizationRequest(callbackUrl.url);
						break;
					case 'dc_api_request':
						await processDcApiRequest(callbackUrl.url);
						break;
					default:
						throw new OIDFlowError({
							code: 'UNSUPPORTED_CALLBACK',
							message: 'Unsupported callback type',
						});
				}
			} catch (error) {
				handleOID4VPError(error);
			} finally {
				release();
			}
		})();

		return () => {
			release();
		};
		// One-shot flow: runs once on mount, guarded by flowIsActive ref.
		// All deps are stable at mount time. Re-running would restart the protocol flow.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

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
