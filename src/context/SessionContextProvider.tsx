import React, { useContext, useEffect, useCallback, useRef, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import StatusContext from './StatusContext';
import { useApi, useTokenRequest } from '../api';
import SessionContext, { SessionContextValue } from './SessionContext';
import { fetchKeyConfig, HpkeConfig } from '@/lib/utils/ohttpHelpers';
import { INACTIVE_LOGOUT_MILLIS, OHTTP_KEY_CONFIG } from '@/config';
import { logger } from '../logger';
import useErrorDialog from '@/hooks/useErrorDialog';
import { useOIDFlowClientAuthStore } from '@/hooks/useOIDFlowClientAuthStore';
import { useAuthTokens } from '@/hooks/useAuthTokens';
import { useOnUserInactivity } from '@/hooks/useOnUserInactivity';
import { SessionRecoveryPopup } from '@/components/Popups/SessionRecoveryPopup';
import { usePrivateData } from '@/hooks/usePrivateData';
import { UserId } from '@/api/types';
import { fromBase64Url } from '@/lib/utils';

export const SessionContextProvider = ({ children }: React.PropsWithChildren) => {
	const { isOnline } = useContext(StatusContext);
	const authTokens = useAuthTokens();
	const backendRequest = useTokenRequest(authTokens, 'backend');
	const backendRequestRef = useRef(backendRequest);
	backendRequestRef.current = backendRequest;

	const {
		privateData,
		isOpen,
		isResumed,
		state,
	} = usePrivateData();

	const isResumedRef = useRef(isResumed);
	isResumedRef.current = isResumed;

	const [sessionRecovery, setSessionRecovery] = useState<{
		resolve: () => void;
		reject: (reason?: unknown) => void;
	} | null>(null);

	const api = useApi({ isOnline, authTokens, privateData });
	const isLoggedIn = useMemo(() => api.isLoggedIn() && isOpen, [api, isOpen]);
	const { displayError } = useErrorDialog();
	const { t } = useTranslation();

	const [walletStateLoaded, setWalletStateLoaded] = useState<boolean>(false);
	const [obliviousKeyConfig, setObliviousKeyConfig] = useState<HpkeConfig>(null);

	const loginIsOnlineRef = useRef<boolean | null>(null);
	const sessionClearedRef = useRef(false);
	const consumeSessionCleared = useCallback(() => {
		const wasCleared = sessionClearedRef.current;
		sessionClearedRef.current = false;
		return wasCleared;
	}, []);

	const oidFlowClientAuthMaterialManager = useOIDFlowClientAuthStore();

	const sessionCleanupRef = useRef<Promise<void> | null>(null);

	useEffect(() => {
		if (isLoggedIn) {
			sessionCleanupRef.current = null;
		}
	}, [isLoggedIn]);

	// Memoize clearSession using useCallback
	const clearSession = useCallback(() => {
		if (!sessionCleanupRef.current) {
			window.history.replaceState({}, '', `${window.location.pathname}`);
			sessionClearedRef.current = true;
			oidFlowClientAuthMaterialManager.clear();
			logger.debug('[Session Context] Clear Session');
			sessionCleanupRef.current = api.clearSession();
		}
		return sessionCleanupRef.current;
	}, [api, oidFlowClientAuthMaterialManager]);

	// A login session without private data cannot be used, so it is ended
	// instead of waiting for data that will not come.
	useEffect(() => {
		if (isResumed && !isOpen && api.isLoggedIn()) {
			void clearSession();
		}
	}, [isResumed, isOpen, api, clearSession]);

	const logout = useCallback(async () => {
		logger.debug('[Session Context] Close private data');
		oidFlowClientAuthMaterialManager.clear();

		// The backend session must end even when closing fails.
		try {
			await privateData.close();
		} catch (error) {
			logger.error('Failed to close private data', error);
		}

		await clearSession();
	}, [privateData, oidFlowClientAuthMaterialManager, clearSession]);

	// Refs, so that the inactivity timer is not restarted on every render.
	const logoutRef = useRef(logout);
	logoutRef.current = logout;

	const isLoggedInRef = useRef(isLoggedIn);
	isLoggedInRef.current = isLoggedIn;

	const logoutIfLoggedIn = useCallback(() => {
		if (!isLoggedInRef.current) return;

		logger.debug('[Session Context] Logging out after inactivity');
		void logoutRef.current();
	}, []);

	useOnUserInactivity(logoutIfLoggedIn, INACTIVE_LOGOUT_MILLIS);

	useEffect(() => {
		return authTokens.onTokenRejection(() => {
			displayError({
				title: t('errors.walletServiceAuth.title'),
				description: t('errors.walletServiceAuth.description'),
				fatal: true,
			});
		});
	}, [displayError, clearSession, authTokens, t]);

	useEffect(() => {
		return authTokens.onSessionExpired(() =>
			new Promise<void>((resolve, reject) => {
				// The resume itself needs the token, and a login from the popup
				// would queue behind it, so recovery before it cannot succeed.
				if (!isResumedRef.current) {
					reject(new Error('Session expired before resume'));
					return;
				}

				setSessionRecovery({
					resolve: () => { setSessionRecovery(null); resolve(); },
					reject: (e) => { setSessionRecovery(null); reject(e); },
				});
			}),
		);
	}, [authTokens]);

	useEffect(() => {
		if (!state) return;

		if (state.settings['useOblivious'] === "true") {
			// To use oblivious, keys must be fetched.
			// Delay setWalletStateLoaded till then.
			async function fetchKeyConfigAndUpdate() {
				const keyConfig = await fetchKeyConfig(OHTTP_KEY_CONFIG);
				setObliviousKeyConfig(keyConfig);
				setWalletStateLoaded(true);
			}
			fetchKeyConfigAndUpdate();
		} else {
			setObliviousKeyConfig(null);
			setWalletStateLoaded(true);
		}
	}, [state]);

	const forgetUser = useCallback(async (userHandleB64u: string) => {
		const userId = UserId.fromUserHandle(fromBase64Url(userHandleB64u)).id;

		await privateData.forgetUser(userId);
	}, [privateData]);

	const hasUnsyncedChanges = useCallback(async (userHandleB64u: string) => {
		const userId = UserId.fromUserHandle(fromBase64Url(userHandleB64u)).id;

		return await privateData.hasUnsyncedChanges(userId);
	}, [privateData]);

	const value: SessionContextValue = useMemo(() => ({
		api,
		isLoggedIn: isLoggedIn,
		logout,
		forgetUser,
		hasUnsyncedChanges,
		obliviousKeyConfig,
		consumeSessionCleared,
		oidFlowClientAuthMaterialManager,
		authTokens,
	}), [
		api,
		logout,
		forgetUser,
		hasUnsyncedChanges,
		isLoggedIn,
		obliviousKeyConfig,
		consumeSessionCleared,
		oidFlowClientAuthMaterialManager,
		authTokens,
	]);

	useEffect(() => {
		if (isLoggedIn === true) {
			if (loginIsOnlineRef.current === null) {
				loginIsOnlineRef.current = isOnline;
			} else if (loginIsOnlineRef.current !== isOnline) {
				logout();
			}
		} else {
			loginIsOnlineRef.current = null;
		}
	}, [isLoggedIn, isOnline, logout]);

	if (api.isLoggedIn() === true && (!isResumed || (isOpen && !walletStateLoaded))) {
		return <></>
	}
	return (
		<SessionContext.Provider value={value}>
			{children}
			{sessionRecovery && (
				<SessionRecoveryPopup
					recovery={sessionRecovery}
					onLogout={() => logout()}
				/>
			)}
		</SessionContext.Provider>
	);
};
