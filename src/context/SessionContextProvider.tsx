import React, { useContext, useEffect, useCallback, useRef, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import StatusContext from './StatusContext';
import { useApi, useTokenRequest } from '../api';
import { KeystoreEvent, SESSION_TAB_ID_KEY, useLocalStorageKeystore } from '../services/LocalStorageKeystore';
import keystoreEvents from '../services/keystoreEvents';
import SessionContext, { SessionContextValue } from './SessionContext';
import { useLocalStorage, useSessionStorage } from '@/hooks/useStorage';
import { fetchKeyConfig, HpkeConfig } from '@/lib/utils/ohttpHelpers';
import { OHTTP_KEY_CONFIG } from '@/config';
import { logger } from '../logger';
import useErrorDialog from '@/hooks/useErrorDialog';
import { useOIDFlowClientAuthStore } from '@/hooks/useOIDFlowClientAuthStore';
import { useAuthServerClient } from '@/hooks/useAuthServerClient';
import { getTenantFromUrlPath } from '@/lib/tenant';
import { AuthTokens } from '@/lib/auth';
import { SessionRecoveryPopup } from '@/components/Popups/SessionRecoveryPopup';
import { PrivateDataManager, PrivateDataApiClient, PRIVATE_DATA_AAD, isPermitExpired } from '@/lib/private-data';
import { useHttpClient } from '@/hooks/useHttpClient';
import { OnDecrypt, OnEncrypt, OnEncryptForSession } from '@/services/keystore';
import { UserId } from '@/api/types';
import { fromBase64Url } from '@/lib/utils';

export const SessionContextProvider = ({ children }: React.PropsWithChildren) => {
	const { isOnline } = useContext(StatusContext);
	const authServerClient = useAuthServerClient();
	const httpClient = useHttpClient();
	const tenantId = getTenantFromUrlPath();
	const authTokens = useMemo(
		() => AuthTokens.fromStorage({
			authServerClient,
			tenantId,
			storage: window.sessionStorage,
		}),
		[authServerClient, tenantId],
	);
	const backendRequest = useTokenRequest(authTokens, 'backend');
	const backendRequestRef = useRef(backendRequest);
	backendRequestRef.current = backendRequest;

	const httpClientRef = useRef(httpClient);
	httpClientRef.current = httpClient;

	const authTokensRef = useRef(authTokens);
	authTokensRef.current = authTokens;

	const [
		privateDataManager,
		setPrivateDataManager,
	] = useState<PrivateDataManager | null>(null);

	useEffect(() => {
		const pdm = new PrivateDataManager({
			localStorage: window.localStorage,
			sessionStorage: window.sessionStorage,
			apiClient: new PrivateDataApiClient({
				httpClient: httpClientRef.current,
				getAuthToken: async () => (await authTokensRef.current.ensureBackendToken()).raw,
			}),
		});

		void (async () => {
			try {
				await pdm.resume();
			} catch (e) {
				logger.error('Failed to resume private data session', e);
			}
		})();

		setPrivateDataManager(pdm);

		return () => {
			void pdm.dispose();
		};
	}, []);

	const [sessionRecovery, setSessionRecovery] = useState<{
		resolve: () => void;
		reject: (reason?: unknown) => void;
	} | null>(null);
	const recoveryRef = useRef<Promise<void> | null>(null);

	// Shared, so writes failing together open one prompt.
	const recoverSession = useCallback((): Promise<void> => {
		recoveryRef.current ??= new Promise<void>((resolve, reject) => {
			setSessionRecovery({
				resolve: () => { recoveryRef.current = null; setSessionRecovery(null); resolve(); },
				reject: (e) => { recoveryRef.current = null; setSessionRecovery(null); reject(e); },
			});
		});
		return recoveryRef.current;
	}, []);

	const withPermitRecovery = useCallback(async (encrypt: () => Promise<Uint8Array>): Promise<Uint8Array> => {
		try {
			return await encrypt();
		} catch (err) {
			if (!isPermitExpired(err)) throw err;
			await recoverSession();
			return await encrypt();
		}
	}, [recoverSession]);

	const onWrapKey = useCallback<OnEncrypt>(
		async (contentKey) => {
			if (!privateDataManager) throw new Error('Private data manager not ready');
			return await withPermitRecovery(() => privateDataManager.encrypt(contentKey, PRIVATE_DATA_AAD));
		},
		[privateDataManager, withPermitRecovery],
	);

	const onUnwrapKey = useCallback<OnDecrypt>(
		async (ciphertext) => {
			if (!privateDataManager) throw new Error('Private data manager not ready');
			return await privateDataManager.decrypt(ciphertext, PRIVATE_DATA_AAD);
		},
		[privateDataManager],
	);

	const onEncryptForSession = useCallback<OnEncryptForSession>(
		async (plaintext) => {
			if (!privateDataManager) throw new Error('Private data manager not ready');
			return await withPermitRecovery(() => privateDataManager.encryptForSession(plaintext, PRIVATE_DATA_AAD));
		},
		[privateDataManager, withPermitRecovery],
	);

	const api = useApi({ isOnline, authTokens, privateDataManager });
	const keystore = useLocalStorageKeystore(keystoreEvents, onWrapKey, onUnwrapKey, onEncryptForSession);
	const { getCalculatedWalletState } = keystore;
	const isLoggedIn = useMemo(() => api.isLoggedIn() && keystore.isOpen(), [keystore, api]);
	const { displayError } = useErrorDialog();
	const { t } = useTranslation();

	const [walletStateLoaded, setWalletStateLoaded] = useState<boolean>(false);
	const [obliviousKeyConfig, setObliviousKeyConfig] = useState<HpkeConfig>(null);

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
			oidFlowClientAuthMaterialManager.clear();
			logger.debug('[Session Context] Clear Session');
			sessionCleanupRef.current = api.clearSession();
		}
		return sessionCleanupRef.current;
	}, [api, oidFlowClientAuthMaterialManager]);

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
		const S = getCalculatedWalletState();
		if (S) {
			if (S.settings['useOblivious'] === "true") {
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
		}
	}, [getCalculatedWalletState]);

	const forgetUser = useCallback(async (userHandleB64u: string) => {
		await keystore.forgetUser(userHandleB64u);
		await privateDataManager?.forgetUser(UserId.fromUserHandle(fromBase64Url(userHandleB64u)).id);
	}, [keystore, privateDataManager]);

	const value: SessionContextValue = useMemo(() => ({
		api,
		isLoggedIn: isLoggedIn,
		keystore,
		logout,
		forgetUser,
		obliviousKeyConfig,
		consumeSessionCleared,
		oidFlowClientAuthMaterialManager,
		authTokens,
	}), [
		api,
		keystore,
		logout,
		forgetUser,
		isLoggedIn,
		obliviousKeyConfig,
		consumeSessionCleared,
		oidFlowClientAuthMaterialManager,
		authTokens,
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

	if ((api.isLoggedIn() === true && (keystore.isOpen() === false || !walletStateLoaded))) {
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
