import React, { useContext, useEffect, useCallback, useRef, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import StatusContext from './StatusContext';
import { useApi } from '../api';
import { KeystoreEvent, SESSION_TAB_ID_KEY, useLocalStorageKeystore } from '../services/LocalStorageKeystore';
import keystoreEvents from '../services/keystoreEvents';
import SessionContext, { SessionContextValue } from './SessionContext';
import { useLocalStorage, useSessionStorage } from '@/hooks/useStorage';
import { fetchKeyConfig, HpkeConfig } from '@/lib/utils/ohttpHelpers';
import { OHTTP_KEY_CONFIG } from '@/config';
import { forgetCors } from '@sirosfoundation/siros-wallet-core/browser.js';
import { logger } from '../logger';
import useErrorDialog from '@/hooks/useErrorDialog';
import { useOIDFlowClientAuthStore } from '@/hooks/useOIDFlowClientAuthStore';
import { useAuthServerClient } from '@/hooks/useAuthServerClient';
import { getTenantFromUrlPath } from '@/lib/tenant';
import { AuthTokens } from '@/lib/auth';
import { SessionRecoveryPopup } from '@/components/Popups/SessionRecoveryPopup';

export const SessionContextProvider = ({ children }: React.PropsWithChildren) => {
	const { isOnline } = useContext(StatusContext);
	const authServerClient = useAuthServerClient();
	const tenantId = getTenantFromUrlPath();
	const authTokens = useMemo(
		() => AuthTokens.fromStorage({
			authServerClient,
			tenantId,
			storage: window.sessionStorage,
		}),
		[authServerClient, tenantId],
	);
	const api = useApi({ isOnline, authTokens });
	const keystore = useLocalStorageKeystore(keystoreEvents);
	const isLoggedIn = useMemo(() => api.isLoggedIn() && keystore.isOpen(), [keystore, api]);
	const { displayError } = useErrorDialog();
	const { t } = useTranslation();

	const wallet = isLoggedIn ? keystore.getCalculatedWalletState() : null;
	const requiresRelay = wallet?.settings['useOblivious'] === 'true';
	const relayAccount = requiresRelay ? keystore.getUserHandleB64u() : null;
	const [relay, setRelay] = useState<{ account: string; keys: HpkeConfig } | null>(null);
	const obliviousKeyConfig = relayAccount && relay?.account === relayAccount ? relay.keys : null;

	const [sessionRecovery, setSessionRecovery] = useState<{
		resolve: () => void;
		reject: (reason?: unknown) => void;
	} | null>(null);

	// A unique id for each logged in tab
	/**
	 * @deprecated Replaced by ActiveTabLock.
	 */
	const [globalTabId] = useLocalStorage<string | null>("globalTabId", null);
	/**
	 * @deprecated Replaced by ActiveTabLock.
	 */
	const [tabId] = useSessionStorage<string | null>(SESSION_TAB_ID_KEY, null);

	const loginIsOnlineRef = useRef<boolean | null>(null);
	const sessionClearedRef = useRef(false);
	const consumeSessionCleared = useCallback(() => {
		const wasCleared = sessionClearedRef.current;
		sessionClearedRef.current = false;
		return wasCleared;
	}, []);

	const oidFlowClientAuthMaterialManager = useOIDFlowClientAuthStore();

	// Use a ref to hold a stable reference to the clearSession function
	const clearSessionRef = useRef<() => Promise<void>>(null);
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
			forgetCors(authTokens);
			oidFlowClientAuthMaterialManager.clear();
			logger.debug('[Session Context] Clear Session');
			sessionCleanupRef.current = api.clearSession();
		}
		return sessionCleanupRef.current;
	}, [api, authTokens, oidFlowClientAuthMaterialManager]);

	// Update the ref whenever clearSession changes
	useEffect(() => {
		clearSessionRef.current = clearSession;
	}, [clearSession]);

	// The close() will dispatch Event CloseSessionTabLocal in order to call the clearSession
	const logout = useCallback(async () => {
		logger.debug('[Session Context] Close Keystore');
		oidFlowClientAuthMaterialManager.clear();
		await keystore.close();
		await clearSession();
	}, [keystore, oidFlowClientAuthMaterialManager, clearSession]);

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
				setSessionRecovery({
					resolve: () => { setSessionRecovery(null); resolve(); },
					reject: (e) => { setSessionRecovery(null); reject(e); },
				});
			}),
		);
	}, [authTokens]);

	useEffect(() => {
		// Handler function that calls the current clearSession function
		const handleClearSession = () => {
			if (clearSessionRef.current) {
				clearSessionRef.current();
			}
		};

		// Add event listener
		keystoreEvents.addEventListener(KeystoreEvent.CloseSessionTabLocal, handleClearSession);

		// Cleanup event listener to prevent duplicates
		return () => {
			keystoreEvents.removeEventListener(KeystoreEvent.CloseSessionTabLocal, handleClearSession);
		};
	}, []);

	useEffect(() => {
		if (!relayAccount) {
			setRelay(null);
			return;
		}
		if (obliviousKeyConfig) return;

		let active = true;
		async function loadKeys() {
			if (!active) return;
			try {
				const keys = await fetchKeyConfig(OHTTP_KEY_CONFIG);
				if (active) setRelay({ account: relayAccount, keys });
			} catch {
				if (active) displayError({
					title: t('openIdCallback.errorCodes.CONNECTION_LOST.title'),
					description: t('openIdCallback.errorCodes.CONNECTION_LOST.description'),
					onClose: loadKeys,
				});
			}
		}
		void loadKeys();
		return () => { active = false; };
	}, [relayAccount, obliviousKeyConfig, displayError, t]);

	const value: SessionContextValue = useMemo(() => ({
		api,
		isLoggedIn: isLoggedIn,
		keystore,
		logout,
		obliviousKeyConfig,
		consumeSessionCleared,
		oidFlowClientAuthMaterialManager,
		authTokens,
	}), [
		api,
		keystore,
		logout,
		isLoggedIn,
		obliviousKeyConfig,
		consumeSessionCleared,
		oidFlowClientAuthMaterialManager,
		authTokens
	]);

	/**
	 * @deprecated Replaced by ActiveTabLock.
	 */
	useEffect(() => {
		if (api && keystore && api.isLoggedIn() === true && keystore.isOpen() === false && ((tabId && globalTabId && tabId !== globalTabId) || (!tabId && globalTabId))) {
			clearSession();
		}
	}, [globalTabId, tabId, clearSession, api, keystore]);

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

	if (api.isLoggedIn() && (!wallet || (requiresRelay && !obliviousKeyConfig))) return null;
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
