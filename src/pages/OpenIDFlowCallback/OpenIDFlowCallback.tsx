import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import OpenID4VPContext from '@/context/OpenID4VPContext';
import { Navigate, useNavigate } from 'react-router';
import { useTranslation } from 'react-i18next';
import { jsonToLog, logger } from '@/logger';
import { OIDFlowError } from '@/lib/openid-flow/errors';
import { translateOIDFlowError } from '@/lib/openid-flow/utils/translateOIDFlowError';
import { OIDFlowCallbackURL, OIDFlowProgressEvent } from '@/lib/openid-flow/types/OIDFlowTypes';
import useErrorDialog from '@/hooks/useErrorDialog';
import useOID4VCIFlow from '@/hooks/useOID4VCIFlow';
import useOID4VPFlow from '@/hooks/useOID4VPFlow';
import { useTxCodeInput } from '@/context/TxCodeInputContext';
import { TxCodeInputPopup } from '@/components/Popups/TxCodeInputPopup';
import Spinner from '@/components/Shared/Spinner';
import { useOIDFlowTransport } from '@/context/OIDFlowTransportContext';
import { useTenant } from '@/context/TenantContext';
import { parseOIDFlowCallbackUrl } from '@/lib/openid-flow/utils/oidFlowCallbackUrl';
import IssuanceWarningPopup from '@/components/Popups/IssuanceWarningPopup';
import OfferReview, { type OfferPrompt } from '@/components/Popups/OfferReview';
import WalletReview from '@/components/Popups/WalletReview';
import { ReviewPage } from '@/components/Popups/ReviewLayout';
import { ExternalLink, TriangleAlert } from 'lucide-react';
import { sanitizeRedirectUrl } from '@/lib/utils/sanitizeRedirectUrl';
import { useStatusContext } from '@/hooks/useStatusContext';

type OpenIDFlowCallbackProps = {
	callbackUrl: OIDFlowCallbackURL;
}

type OpenIDFlowCallbackHandler = React.FC<OpenIDFlowCallbackProps>;

const OpenIDFlowCallback: React.FC = () => {
	const { transportReady } = useOIDFlowTransport();
	/**
	 * Parse the callback URL on initial load to determine the flow type and relevant parameters.
	 */
	const callbackUrl: OIDFlowCallbackURL = useMemo(() => {
		const url = new URL(window.location.href);

		return parseOIDFlowCallbackUrl(url);
	}, []);

	if (callbackUrl.protocol === 'oid4vci' && !transportReady) return <Spinner />;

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
	const started = useRef(false);
	const warningResolverRef = useRef<((proceed: boolean) => void) | null>(null);
	const [review, setReview] = useState<OfferPrompt>();
	const [authorization, setAuthorization] = useState<{ origin: string; close(accept: boolean): void }>();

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
		ready = true, transportType,
		handleCredentialOffer,
		requestWithPreAuthorization,
		handleAuthorizationResponse,
		handleReceivedCredentials,
	} = useOID4VCIFlow({
		authorize: (origin, open) => new Promise((resolve, reject) => setAuthorization({ origin, close: accept => {
			setAuthorization(undefined);
			if (accept) resolve(open());
			else reject(new Error('Cancelled'));
		} })),
		review: offer => new Promise(resolve => setReview({ ...offer, close: ids => {
			setReview(undefined);
			resolve(ids);
		} })),
		txCode: prompt => requestTxCode({
			description: prompt.description,
			length: prompt.length,
			inputMode: prompt.input_mode === 'text' ? 'text' : 'numeric',
		}),
		onError: handleError,
		onProgress: handleProgress,
		onIssuanceWarnings: handleIssuanceWarnings,
	});

	const processCredentialOffer = async (url: URL) => {
		// Remove bearer grants before loading issuer resources or showing approval.
		cleanupUrl();
		const offer = await handleCredentialOffer(url);
		if (transportType === 'direct') return !offer.error;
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

		if (!offer.success) return false;
		if (offer.credentials?.length) {
			return (await handleReceivedCredentials(offer)).success;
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

		if (!preAuthResult.success) return false;
		if (preAuthResult.credentials?.length) return (await handleReceivedCredentials(preAuthResult)).success;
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

		if (!result.success) return false;
		if (result.credentials?.length) return (await handleReceivedCredentials(result)).success;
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
		if (!ready) {
			if (started.current) navigateHome();
			return;
		}
		let disposed = false;

		const release = blockUpdates('oid4vci-flow');

		queueMicrotask(async () => {
			if (disposed || started.current) return;
			started.current = true;
			try {
				switch (callbackUrl.type) {
					case 'credential_offer':
						if (await processCredentialOffer(callbackUrl.url) === false) return;
						break;
					case 'authorization_code':
						if (await processAuthorizationCode(callbackUrl.url) === false) return;
						break;
					default:
						throw new OIDFlowError({
							code: 'UNSUPPORTED_CALLBACK',
							message: 'Unsupported callback type',
						});
				}

				if (!disposed) navigateHome();
			} catch (error) {
				if (disposed) return;
				logger.error('Error in OID4VCI flow:', error);
				displayError({
					...translateOIDFlowError(t, error, 'vciFlowError'),
					onClose: () => navigateHome(),
				});
			} finally {
				release();
			}
		});

		return () => {
			disposed = true;
			release();
		};
		// Start once after the key provider mounts. Renders during review must leave the flow intact.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [ready, callbackUrl]);

	if (!ready) return <Spinner />;
	return (
		<>
			<Spinner />
			{review && <OfferReview {...review} />}
			{authorization && <ReviewPage title={t('issuance.authorize')} icon={ExternalLink} accept={t('common.continue')} decline={t('common.cancel')}
				onDecline={() => authorization.close(false)} onAccept={() => authorization.close(true)}>
				<bdi className="max-w-full rounded-xl bg-lm-gray-200 px-4 py-3 font-semibold dark:bg-dm-gray-800">{authorization.origin}</bdi>
			</ReviewPage>}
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

const OpenID4VPFlow: OpenIDFlowCallbackHandler = ({ callbackUrl }) => {
	const { t } = useTranslation();
	const navigateHome = useNavigateHome();
	const capabilities = useContext(OpenID4VPContext);
	const prompt = useOID4VPFlow(callbackUrl, navigateHome, capabilities);
	const [sending, setSending] = useState(false);
	if (!prompt) return sending ? <div className="grid min-h-dvh place-content-center justify-items-center gap-4" role="status">
		<Spinner standalone />
		<p className="font-semibold">{t('presentCredentialsFlow.sharing.sending')}</p>
	</div> : <Spinner />;
	if ('screen' in prompt) return <WalletReview screen={prompt.screen} onClose={choice => {
		setSending(!!choice);
		prompt.onClose(choice);
	}} />;

	const dismiss = () => prompt.onClose('dismiss');
	return <ReviewPage title={t('openIdCallback.vpFlowError.title')} icon={TriangleAlert} decline={t('walletReview.cancel')} accept={t('walletReview.sendError')}
		onDecline={dismiss} onAccept={() => prompt.onClose('return')}>
		<p>{t('walletReview.releaseError')}</p>
		<div className="w-full rounded-xl bg-lm-gray-200 p-4 dark:bg-dm-gray-800">
			<bdi className="block font-semibold">{prompt.recipient}</bdi>
			<bdi className="mt-1 block text-sm">{prompt.error}</bdi>
		</div>
	</ReviewPage>;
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
