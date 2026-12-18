import axios, { AxiosResponse, isAxiosError } from 'axios';
import { ok, err, Result } from '@sirosfoundation/result';

import * as config from '../config';
import { logger } from '../logger';
import { jsonParseTaggedBinary, jsonStringifyTaggedBinary, toBase64Url, transformTaggedResponse } from '@/lib/utils';
import { EncryptedContainer, makeAssertionPrfExtensionInputs, parsePrivateData, serializePrivateData } from '../services/keystore';
import { CachedUser, SESSION_USER_HANDLE_KEY, LocalStorageKeystore } from '../services/LocalStorageKeystore';
import { UserId, Verifier } from './types';
import { useEffect, useCallback, useMemo, useRef } from 'react';
import { useNavigate } from 'react-router';
import { UseStorageHandle, useClearStorages, useLocalStorage, useSessionStorage } from '../hooks/useStorage';
import { addItem, getItem, EXCLUDED_INDEXEDDB_PATHS } from '../indexedDB';
import { loginWebAuthnBeginOffline } from './LocalAuthentication';
import { withAuthenticatorAttachmentFromHints, withHintsFromAllowCredentials } from '@/lib/utils/webauthn';
import { getTenantFromUrlPath, setStoredTenant, clearStoredTenant } from '../lib/tenant';
import { clearOIDCState } from '../lib/oidc';
import { AuthTokens } from '@/lib/auth';
import { useAuthServerClient } from '@/hooks/useAuthServerClient';
import { UnsupportedSchemaVersionError } from '../services/WalletStateSchemaCommon';
import { notify } from '../context/notifier';
import { PrivateDataManager, pendingUploadKey } from '@/lib/private-data';
import { getKnownUser, writeKnownUser } from '@/lib/known-users';

const walletBackendUrl = config.BACKEND_URL;

type SessionState = {
	uuid: string;
	username: string,
	displayName: string,
	webauthnCredentialCredentialId: string,
	authenticationType: 'signup' | 'login',
	showWelcome: boolean,
	showLabelSecurityKey: boolean,
}

type SignupWebauthnError = (
	'passkeySignupFailedServerError'
	| 'passkeySignupFailedTryAgain'
	| 'passkeySignupFinishFailedServerError'
	| 'passkeySignupKeystoreFailed'
	| 'passkeySignupPrfNotSupported'
	| 'inviteRequired'
	| 'inviteInvalid'
	| 'oidcTokenExpired'
	| { errorId: 'prfRetryFailed', retryFrom: SignupWebauthnRetryParams }
);
type SignupWebauthnRetryParams = { beginData: any, credential: PublicKeyCredential };

export type LoginWebauthnError =
	| 'unsupportedVersion'
	| 'loginKeystoreFailed'
	| 'passkeyInvalid'
	| 'passkeyLoginFailedTryAgain'
	| 'passkeyLoginFailedServerError'
	| 'oidcTokenExpired'
	| 'x-private-data-etag'
	| 'userNotFound'
	| 'passkeyNotAccepted';

export type ClearSessionEvent = {};
export const CLEAR_SESSION_EVENT = 'clearSession';
export type ApiEventType = typeof CLEAR_SESSION_EVENT;
export const SESSION_STATE_KEY = 'sessionState';
const events: EventTarget = new EventTarget();


export interface BackendApi {
	del(path: string): Promise<AxiosResponse>,
	get(path: string): Promise<AxiosResponse>,
	getExternalEntity(path: string, options?: { headers?: { [header: string]: string } }, forceIndexDB?: boolean): Promise<AxiosResponse>,
	post(path: string, body: object): Promise<AxiosResponse>,

	getSession(): SessionState,
	isLoggedIn(): boolean,
	clearSession(): Promise<void>,

	authTokens: AuthTokens,

	getAllVerifiers(): Promise<Verifier[]>,
	getAllPresentations(): Promise<{ vp_list: any[] }>,
	initiatePresentationExchange(verifier_id: number, scope_name: string): Promise<{ redirect_to?: string }>,

	loginWebauthn(
		keystore: LocalStorageKeystore,
		promptForPrfRetry: () => Promise<boolean | AbortSignal>,
		webauthnHints: string[],
		userId: string | undefined,
		urlTenantId?: string,
		oidcIdToken?: string,
	): Promise<
		Result<void, LoginWebauthnError>
	>,
	signupWebauthn(
		name: string,
		keystore: LocalStorageKeystore,
		promptForPrfRetry: () => Promise<boolean | AbortSignal>,
		webauthnHints: string[],
		retryFrom?: SignupWebauthnRetryParams,
		tenantId?: string,
		inviteCode?: string,
		oidcIdToken?: string,
	): Promise<Result<void, SignupWebauthnError>>,
	updatePrivateData(newPrivateData: EncryptedContainer): Promise<void>,
	updatePrivateDataEtag(resp: AxiosResponse): AxiosResponse,

	updateShowWelcome(showWelcome: boolean): void,
	updateShowLabelSecurityKey(show: boolean): void,

	addEventListener(type: ApiEventType, listener: EventListener, options?: boolean | AddEventListenerOptions): void,
	removeEventListener(type: ApiEventType, listener: EventListener, options?: boolean | EventListenerOptions): void,
	/** Register a storage hook handle to be cleared when `useApi().clearSession()` is invoked. */
	useClearOnClearSession<T>(storageHandle: UseStorageHandle<T>): UseStorageHandle<T>,

	syncPrivateData(
		cachedUser: CachedUser | undefined,
		keystore?: LocalStorageKeystore,
	): Promise<Result<void,
		| 'unsupportedVersion'
		| 'syncFailed'
		| 'loginKeystoreFailed'
		| 'passkeyInvalid'
		| 'passkeyLoginFailedTryAgain'
		| 'passkeyLoginFailedServerError'
		| 'x-private-data-etag'
	>>;
}

export type UseApiProps = {
	isOnline: boolean;
	authTokens: AuthTokens;
	privateDataManager: PrivateDataManager | null;
}

export function useApi({
	isOnline: isOnlineProp = true,
	authTokens,
	privateDataManager,
}: UseApiProps): BackendApi {
	const isOnline = useMemo(() => isOnlineProp === null ? true : isOnlineProp, [isOnlineProp]);
	const authServer = useAuthServerClient();
	const tenantId = getTenantFromUrlPath() ?? 'default';
	const [userHandle,] = useSessionStorage<string | null>(SESSION_USER_HANDLE_KEY, null);
	const [cachedUsers] = useLocalStorage<CachedUser[] | null>("cachedUsers", null);
	const [sessionState, setSessionState, clearSessionState] = useSessionStorage<SessionState | null>(SESSION_STATE_KEY, null);

	/**
	 * Synchronization tag for the encrypted private data. To prevent data loss,
	 * this MUST be refreshed only when a new version of the private data is
	 * loaded into the keystore or successfully uploaded to the server.
	 */
	const getPrivateDataEtag = useCallback(() => {
		return jsonParseTaggedBinary(localStorage.getItem('privateDataEtag'));
	}, []);

	const setPrivateDataEtag = useCallback((v: string) => {
		localStorage.setItem('privateDataEtag', jsonStringifyTaggedBinary(v));
	}, []);

	const removePrivateDataEtag = useCallback(() => {
		localStorage.removeItem('privateDataEtag');
	}, []);

	const hasPendingUpload = useCallback((): boolean => {
		return !!userHandle && localStorage.getItem(pendingUploadKey(userHandle)) !== null;
	}, [userHandle]);

	const markPendingUpload = useCallback(() => {
		if (userHandle) localStorage.setItem(pendingUploadKey(userHandle), '1');
	}, [userHandle]);

	const clearPendingUpload = useCallback(() => {
		if (userHandle) localStorage.removeItem(pendingUploadKey(userHandle));
	}, [userHandle]);

	const authedRequest = useTokenRequest(authTokens, 'backend', getPrivateDataEtag);
	const anonRequest = useTokenRequest(authTokens, 'anonymous');

	const navigate = useNavigate();
	const clearSessionStorage = useClearStorages(clearSessionState);

	// Define clearSession early so it can be used by token refresh config
	const clearSession = useCallback(async (): Promise<void> => {
		events.dispatchEvent(new CustomEvent<ClearSessionEvent>(CLEAR_SESSION_EVENT));
		// Before the server logout: deleting the permit needs a valid token.
		try {
			await privateDataManager?.lock();
		} catch (e) {
			logger.error('Failed to lock private data', e);
		}
		try {
			await authServer.logout(tenantId ?? 'default');
		} catch (e) {
			logger.error('Failed to clear server session', e);
		}
		clearSessionStorage();
		authTokens.clear();
		removePrivateDataEtag();
		clearStoredTenant(); // Clear tenant on logout
		clearOIDCState('registration'); // Clear OIDC gate tokens on logout
		clearOIDCState('login');
	}, [authServer, authTokens, clearSessionStorage, removePrivateDataEtag, tenantId, privateDataManager]);

	// Stable ref for clearSession to avoid stale closures in token refresh
	const clearSessionRef = useRef<() => Promise<void>>(clearSession);

	useEffect(() => {
		clearSessionRef.current = clearSession;
	}, [clearSession]);


	const updatePrivateDataEtag = useCallback((resp: AxiosResponse): AxiosResponse => {
		const newValue = resp.headers['x-private-data-etag']
		if (newValue) {
			setPrivateDataEtag(newValue);
		}
		return resp;
	}, [setPrivateDataEtag]);

	const getWithLocalDbKey = useCallback(async (
		doGet: (path: string, headers?: Record<string, string>) => Promise<AxiosResponse>,
		path: string,
		dbKey: string,
		options?: { headers?: { [header: string]: string } },
		forceIndexDB: boolean = false,
	): Promise<AxiosResponse> => {
		logger.debug(`Get: ${path} ${isOnline ? 'online' : 'offline'} mode ${isOnline}`);

		if (!isOnline && !EXCLUDED_INDEXEDDB_PATHS.has(path)) {
			return { data: await getItem(path, dbKey) } as AxiosResponse;
		}
		if (forceIndexDB && !EXCLUDED_INDEXEDDB_PATHS.has(path)) {
			const data = await getItem(path, dbKey);
			if (data) return { data } as AxiosResponse;
		}

		const respBackend = await doGet(path, options?.headers ?? {});
		if (!EXCLUDED_INDEXEDDB_PATHS.has(path)) {
			await addItem(path, dbKey, respBackend.data);
		}
		return respBackend;
	}, [isOnline]);

	const get = useCallback(async (
		path: string,
		options?: {
			headers?: { [header: string]: string },
			userUuid?: string,
		},
	): Promise<AxiosResponse> => {
		return getWithLocalDbKey(authedRequest.get, path, sessionState?.uuid || options?.userUuid, options);
	}, [getWithLocalDbKey, authedRequest, sessionState?.uuid]);

	const getExternalEntity = useCallback(async (
		path: string,
		options?: { headers?: { [header: string]: string } },
		force: boolean = false
	): Promise<AxiosResponse> => {
		const tenantId = getTenantFromUrlPath() || 'default';
		// Include tenant in cache key so different tenants have separate caches
		const cacheKey = `${tenantId}:${path}`;
		return getWithLocalDbKey(anonRequest.get, path, cacheKey, options, force);
	}, [getWithLocalDbKey, anonRequest]);

	const fetchInitialData = useCallback(async (
		userUuid: string
	): Promise<void> => {
		try {
			// get('/storage/vc') on home page ('/')
			// get('/storage/vp') on home page ('/')
			await get('/user/session/account-info', { userUuid });
			await getExternalEntity('/verifier/all', undefined, false);
			// getExternalEntity('/issuer/all') on credentialContext
			// getCredentialIssuerMetadata() on credentialContext
		} catch (error) {
			logger.error('Failed to perform get requests', error);
		}
	}, [get, getExternalEntity]);

	const post = useCallback(async (
		path: string,
		body: object,
		options?: { headers?: { [header: string]: string } },
	): Promise<AxiosResponse> => {
		return authedRequest.post(path, body, options?.headers ?? {});
	}, [authedRequest]);

	const del = useCallback(async (
		path: string,
		options?: { headers?: { [header: string]: string } },
	): Promise<AxiosResponse> => {
		return authedRequest.del(path, options?.headers ?? {});
	}, [authedRequest]);

	const syncPrivateData = useCallback(async (
		cachedUser: CachedUser | undefined,
		keystore?: LocalStorageKeystore,
	): Promise<Result<void,
		| 'unsupportedVersion'
		| 'syncFailed'
		| 'loginKeystoreFailed'
		| 'passkeyInvalid'
		| 'passkeyLoginFailedTryAgain'
		| 'passkeyLoginFailedServerError'
		| 'x-private-data-etag'
	>> => {

		try {
			if (!isOnline) {
				return ok.EMPTY;
			}

			try {
				await privateDataManager?.uploadPendingPermit();
			} catch (e) {
				logger.warn('syncPrivateData: failed to upload pending permit', e);
			}

			// With a pending upload, fetch the remote copy even if it's unchanged,
			// so the merge below uploads it.
			const pendingUpload = hasPendingUpload();
			const getPrivateDataResponse = await get(
				'/user/session/private-data',
				{ headers: pendingUpload ? {} : { 'If-None-Match': getPrivateDataEtag() } },
			);
			if (getPrivateDataResponse.status === 304) {
				return ok.EMPTY; // already synced
			}

			// Try to merge without re-authentication if keystore is available
			if (keystore) {
				try {
					const remotePrivateData = getPrivateDataResponse.data.privateData;
					const mergeResult = await keystore.syncWithRemoteData(remotePrivateData);
					if (mergeResult.ok === false && mergeResult.error === 'unsupportedVersion') {
						notify('unsupportedVersion');
						return err('unsupportedVersion');
					}
					if (mergeResult.ok) {
						const newEtag =
							getPrivateDataResponse.headers?.['x-private-data-etag'] ??
							getPrivateDataResponse.headers?.['etag'];
						const updateResp = updatePrivateDataEtag(
							await post('/user/session/private-data', serializePrivateData(mergeResult.value), {
								headers: newEtag ? { 'X-Private-Data-If-Match': newEtag } : {},
							}),
						);
						if (updateResp.status === 204) {
							clearPendingUpload();
							console.debug('syncPrivateData: merged remote and local data successfully');
							return ok.EMPTY;
						}
					}
				} catch (mergeErr) {
					console.debug('syncPrivateData: silent merge threw, falling back to re-auth', mergeErr);
				}
				console.debug('syncPrivateData: merge failed, falling back to re-authentication flow');
			}

			// Fallback: navigate to sync-fail state for re-authentication
			const queryParams = new URLSearchParams(window.location.search);
			queryParams.delete('user');
			queryParams.delete('sync');

			if (cachedUser && cachedUser.userHandleB64u) {
				queryParams.append('user', cachedUser.userHandleB64u);
			}
			queryParams.append('sync', 'fail');

			navigate(`${window.location.pathname}?${queryParams.toString()}`, { replace: true });
			return err('syncFailed');
		}
		catch (err) {
			if (typeof err === 'object' && err !== null && 'cause' in err && err.cause === 'x-private-data-etag') {
				logger.debug('syncPrivateData: private data etag conflict', err);
				return err('x-private-data-etag');
			}
			logger.error('syncPrivateData failed', err);
			return err('syncFailed');
		}

	}, [getPrivateDataEtag, get, navigate, isOnline, post, updatePrivateDataEtag, hasPendingUpload, clearPendingUpload, privateDataManager]);

	const updateShowWelcome = useCallback((showWelcome: boolean): void => {
		if (sessionState) {
			setSessionState((prevState) => ({
				...prevState,
				showWelcome: showWelcome,
			}));
		}
	}, [sessionState, setSessionState]);

	const updateShowLabelSecurityKey = useCallback((show: boolean): void => {
		if (sessionState) {
			setSessionState((prevState) => ({
				...prevState,
				showLabelSecurityKey: show,
			}));
		}
	}, [sessionState, setSessionState]);

	const getSession = useCallback((): SessionState => {
		return sessionState;
	}, [sessionState]);

	const isLoggedIn = useCallback((): boolean => {
		return getSession() !== null;
	}, [getSession]);

	const setSession = useCallback(async (
		userRecord: any,
		credential: PublicKeyCredential | null,
		authenticationType: 'signup' | 'login'
	): Promise<void> => {
		setSessionState({
			uuid: userRecord.uuid,
			displayName: userRecord.displayName,
			username: userRecord.username,
			webauthnCredentialCredentialId: credential?.id,
			authenticationType,
			showWelcome: authenticationType === 'signup',
			showLabelSecurityKey: authenticationType === 'signup',
		});

		// Keeps the offline copies the keystore stored here; the server's copy
		// must not replace them.
		const existing = await getItem('users', userRecord.uuid);
		await addItem('users', userRecord.uuid, { ...existing, ...userRecord, privateData: existing?.privateData });
		if (isOnline) {
			await fetchInitialData(userRecord.uuid).catch((error) => logger.error('Error in performGetRequests', error));
		}
	}, [setSessionState, fetchInitialData, isOnline]);

	const updatePrivateData = useCallback(async (
		newPrivateData: EncryptedContainer,
	): Promise<void> => {
		try {
			// Cleared only once the upload succeeds, so offline writes, conflicts
			// and failures all leave it set for the next sync.
			markPendingUpload();
			if (!isOnline) {
				logger.debug("Cannot write to remote keystore while offline");
				return;
			}
			const updateResp = updatePrivateDataEtag(
				await post('/user/session/private-data', serializePrivateData(newPrivateData)),
			);
			if (updateResp.status === 204) {
				clearPendingUpload();
				return;
			} else {
				logger.error("Failed to update private data", updateResp.status, updateResp);
				return Promise.reject(updateResp);
			}
		} catch (e) {
			// The app can still think it's online right after the backend
			// goes away. Treat that like offline, so the caller still stores
			// the change locally; the pending upload syncs it later.
			if (isAxiosError(e) && !e.response) {
				logger.debug("Backend unreachable, keeping the write for the next sync");
				return;
			}
			logger.error("Failed to update private data", e, e?.response?.status);
			if ((e?.response?.status === 412 && (e?.headers ?? {})['x-private-data-etag']) || (e.cause === 'x-private-data-etag')) {
				logger.error("Private data version conflict", { cause: 'x-private-data-etag' });
				const cachedUser = cachedUsers.filter((u) => u.userHandleB64u === userHandle)[0];
				await syncPrivateData(cachedUser);
				return;
			}
			throw e;
		}
	}, [post, updatePrivateDataEtag, cachedUsers, userHandle, syncPrivateData, isOnline, markPendingUpload, clearPendingUpload]);

	const getAllVerifiers = useCallback(async (): Promise<Verifier[]> => {
		try {
			const result = await getExternalEntity('/verifier/all', undefined, true);
			const verifiers = result.data;
			logger.debug("verifiers = ", verifiers)
			return verifiers;
		}
		catch (error) {
			logger.error("Failed to fetch all verifiers", error);
			throw error;
		}
	}, [getExternalEntity]);

	const getAllPresentations = useCallback(async (): Promise<{ vp_list: any[] }> => {
		try {
			const result = await get('/storage/vp');
			return result.data; // Return the Axios response.
		}
		catch (error) {
			logger.error("Failed to fetch all presentations", error);
			throw error;
		}
	}, [get]);

	const initiatePresentationExchange = useCallback(async (
		verifier_id: number,
		scope_name: string
	): Promise<{ redirect_to?: string }> => {
		try {
			const result = await post('/presentation/initiate', { verifier_id, scope_name });
			const { redirect_to } = result.data;
			return { redirect_to };
		}
		catch (error) {
			logger.error("Failed to fetch all verifiers", error);
			throw error;
		}
	}, [post]);

	const loginWebauthn = useCallback(async (
		keystore: LocalStorageKeystore,
		promptForPrfRetry: () => Promise<boolean | AbortSignal>,
		webauthnHints: string[],
		userId: string | undefined,
		urlTenantId?: string,
		oidcIdToken?: string
	): Promise<Result<void, LoginWebauthnError>> => {
		try {
			// Login always uses global endpoints - the backend discovers the tenant
			// from the userHandle which contains a hashed tenant ID.
			// The urlTenantId is kept for redirect handling after tenant discovery.
			logger.debug("Login: using global endpoint, urlTenant for redirect:", urlTenantId);

			const loginTenantId = urlTenantId || 'default';

			const beginData = isOnline
				? await authServer.loginBegin(loginTenantId, oidcIdToken)
				: loginWebAuthnBeginOffline();


			// Local only: there's no session token yet to fetch the chain with.
			const knownPasskeys = userId
				? getKnownUser(window.localStorage, userId)?.passkeys ?? []
				: [];
			const prfInputs = knownPasskeys.length > 0
				? makeAssertionPrfExtensionInputs(knownPasskeys)
				: undefined;

			// Build credential options with PRF inputs
			// allowCredentials improves UX by filtering the credential picker to show only matching passkeys
			// PRF extension inputs (evalByCredential) are needed for passkey decryption
			const getOptions = prfInputs
				? {
					...beginData.getOptions,
					publicKey: {
						...beginData.getOptions.publicKey,
						allowCredentials: prfInputs.allowCredentials,
						extensions: {
							...beginData.getOptions.publicKey.extensions,
							prf: prfInputs.prfInput,
						},
					},
				}
				: beginData.getOptions;
			const credential = await navigator.credentials.get({
				...getOptions,
				publicKey: withHintsFromAllowCredentials({
					...getOptions.publicKey,
					hints: webauthnHints,
				}),
			}) as PublicKeyCredential;
			const response = credential.response as AuthenticatorAssertionResponse;

			// Finish the ceremony and load the user's private data. Online, the
			// finish response only establishes the session cookie; private data is
			// fetched separately using a freshly-minted access token (which also
			// validates that the new session works end-to-end).
			let userRecord: any;
			let privateData: EncryptedContainer;

			if (isOnline) {
				const finishResult = await authServer.loginFinish(
					beginData.challengeId!,
					credential,
					loginTenantId,
					oidcIdToken,
				);
				await authTokens.forceRefreshBackendToken();
				const privateDataResp = updatePrivateDataEtag(
					await authedRequest.get('/user/session/private-data'),
				);
				const serializedPrivateData: Uint8Array = privateDataResp.data.privateData;
				privateData = await parsePrivateData(serializedPrivateData);
				userRecord = {
					uuid: finishResult.uuid,
					displayName: finishResult.displayName,
					tenantId: finishResult.tenantId,
					tenantDisplayName: finishResult.tenantDisplayName,
					privateData: serializedPrivateData,
				};
			} else {
				const userId = UserId.fromUserHandle(response.userHandle);
				userRecord = await getItem("users", userId.id);
				const localCopy = await keystore.readLocalCopy(toBase64Url(response.userHandle));
				if (!userRecord || !localCopy) throw new Error('No local copy to log in with offline');
				privateData = localCopy;
			}

			const knownUser = getKnownUser(window.localStorage, userRecord.uuid);
			writeKnownUser(window.localStorage, {
				userId: userRecord.uuid,
				displayName: userRecord.displayName,
				userHandle: new Uint8Array(response.userHandle),
				tenant: {
					id: userRecord.tenantId ?? 'default',
					displayName: userRecord.tenantDisplayName,
				},
				// The manager fills these in from the chain on unlock.
				passkeys: knownUser?.passkeys ?? [],
				headHash: knownUser?.headHash,
			});

			const passkeys = await privateDataManager.passkeysForPrompt(userRecord.uuid);
			const privateDataUpdate = await keystore.unlockPrf(
				privateData,
				passkeys,
				credential,
				promptForPrfRetry,
				{
					...userRecord,
					userHandle: new Uint8Array(response.userHandle),
				},
				async (credId, _input, output) => privateDataManager.unlock(
					userRecord.uuid,
					credId,
					output,
				),
			);
			if (privateDataUpdate) {
				const [newPrivateData, keystoreCommit] = privateDataUpdate;
				try {
					await updatePrivateData(newPrivateData);
					await keystoreCommit();
				} catch (e) {
					logger.error("Failed to upgrade PRF key", e, e.status);
					if (e?.cause === 'x-private-data-etag') {
						return err('x-private-data-etag');
					}
					return err('loginKeystoreFailed');
				}
			}

			// Store the tenant from response, falling back to 'default' if not provided
			// This ensures we always have a valid tenant context
			const tenantToStore = userRecord.tenantId ?? 'default';
			setStoredTenant(tenantToStore);

			// Store tenant metadata on the cached user for tenant selector
			if (response.userHandle) {
				const userHandleB64u = toBase64Url(response.userHandle);
				keystore.updateCachedUserTenant(userHandleB64u, {
					id: tenantToStore,
					displayName: userRecord.tenantDisplayName,
				});
			}

			await setSession(userRecord, credential, 'login');
			return ok.EMPTY;

		} catch (e) {
			logger.error("Login failed", e);
			const isLoginFinish = e?.config?.url?.endsWith('/auth/passkey/login/finish');

			if (e instanceof UnsupportedSchemaVersionError) {
				return err('unsupportedVersion');
			}
			if (isLoginFinish && e?.response?.status === 404) {
				// Passkey is valid but the account behind it does not exist anymore (user not found)
				return err('userNotFound');
			}
			if (e?.response?.status === 401 && oidcIdToken) {
				// OIDC gate token expired or invalid - user must re-authenticate via IdP
				return err('oidcTokenExpired');
			}
			if (isLoginFinish && e?.response?.status === 401) {
				// Backend rejected the passkey ("authentication failed"), e.g. the account was deleted
				return err('passkeyNotAccepted');
			}
			if (e?.response?.status === 403) {
				// Tenant access denied - passkey belongs to different tenant
				return err('passkeyLoginFailedTryAgain');
			}
			if (e?.name === 'NotAllowedError') {
				// User cancelled or passkey not available
				return err('passkeyLoginFailedTryAgain');
			}
			return err('passkeyLoginFailedServerError');
		}
	}, [authServer, authTokens, authedRequest, updatePrivateDataEtag, updatePrivateData, setSession, isOnline, privateDataManager]);

	const signupWebauthn = useCallback(async (
		name: string,
		keystore: LocalStorageKeystore,
		promptForPrfRetry: () => Promise<boolean | AbortSignal>,
		webauthnHints: string[],
		retryFrom?: SignupWebauthnRetryParams,
		tenantId?: string,
		inviteCode?: string,
		oidcIdToken?: string,
	): Promise<Result<void, SignupWebauthnError>> => {
		// Registration uses the global endpoint with tenantId in request body
		// This ensures the passkey's userHandle encodes the tenant for proper isolation
		const storedTenant = tenantId || getTenantFromUrlPath();

		try {
			const beginData = retryFrom?.beginData || await authServer.registerBegin(
				storedTenant,
				inviteCode,
				oidcIdToken,
			);
			logger.debug("begin", beginData);

			try {
				const prfSalt = crypto.getRandomValues(new Uint8Array(32))
				const credential = retryFrom?.credential || await navigator.credentials.create({
					...beginData.createOptions,
					publicKey: {
						...beginData.createOptions.publicKey,
						user: {
							...beginData.createOptions.publicKey.user,
							name,
							displayName: name,
						},
						extensions: {
							prf: {
								eval: {
									first: prfSalt,
								},
							},
						},
						hints: webauthnHints,
						authenticatorSelection: withAuthenticatorAttachmentFromHints(beginData.createOptions.publicKey.authenticatorSelection, webauthnHints),
					},
				}) as PublicKeyCredential;
				// const response = credential.response as AuthenticatorAttestationResponse;
				logger.debug("created", credential);

				try {
					let created: Awaited<ReturnType<PrivateDataManager['create']>> | undefined;

					const privateData = await keystore.initPrf(
						credential,
						prfSalt,
						promptForPrfRetry,
						{ displayName: name, userHandle: beginData.createOptions.publicKey.user.id },
						async (credId, input, output) => {
							created = await privateDataManager.create(credId, input, output);
						}
					);

					if (!created) throw new Error('No chain created');

					try {
						const serializedPrivateData = serializePrivateData(privateData);
						const finishResult = await authServer.registerFinish(
							beginData.challengeId,
							credential,
							name,
							serializedPrivateData,
							created.firstStep,
							storedTenant,
							oidcIdToken,
						);
						await authTokens.forceRefreshBackendToken();

						// Seed the private-data etag after signup.
						// We want to do this here to ensure the private-data etag is set
						// immediately after signup, avoiding potential race conditions.
						try {
							updatePrivateDataEtag(
								await authedRequest.get('/user/session/private-data')
							);
						} catch (e) {
							logger.error('Failed to seed private-data etag after signup');
							logger.debug('Error details:', e);
						}

						// Store the tenant from the response, falling back to 'default' if not provided
						// This ensures we always have a valid tenant context
						const tenantToStore = finishResult.tenantId ?? 'default';
						setStoredTenant(tenantToStore);

						// Store tenant metadata on the cached user for tenant selector
						const userHandleB64u = toBase64Url(beginData.createOptions.publicKey.user.id);
						keystore.updateCachedUserTenant(userHandleB64u, {
							id: tenantToStore,
							displayName: finishResult.tenantDisplayName,
						});

						writeKnownUser(window.localStorage, {
							displayName: finishResult.displayName,
							userHandle: beginData.createOptions.publicKey.user.id,
							userId: finishResult.uuid,
							passkeys: [{
								credentialId: new Uint8Array(credential.rawId),
								prfInput: prfSalt,
							}],
							tenant: {
								id: tenantToStore,
								displayName: finishResult.tenantDisplayName,
							},
						});

						await created.activate(finishResult.uuid);
						await keystore.storeSessionCopy(userHandleB64u);

						await setSession(
							{
								uuid: finishResult.uuid,
								displayName: finishResult.displayName,
								tenantId: finishResult.tenantId,
								privateData: serializedPrivateData,
							},
							credential,
							'signup',
						);
						return ok.EMPTY;

					} catch (e) {
						if (e?.response?.status === 401) {
							// OIDC gate token expired or invalid - user must re-authenticate via IdP
							return err('oidcTokenExpired');
						}
						return err('passkeySignupFailedServerError');
					}

				} catch (e) {
					logger.error('Signup keystore step failed', e);

					if (e?.cause?.errorId === "prf_retry_failed") {
						return err({ errorId: 'prfRetryFailed', retryFrom: { credential, beginData } });
					} else if (e?.cause?.errorId === "prf_not_supported") {
						return err('passkeySignupPrfNotSupported');
					} else {
						return err('passkeySignupKeystoreFailed');
					}
				}

			} catch (e) {
				return err('passkeySignupFailedTryAgain');
			}

		} catch (e) {
			if (e?.response?.status === 401) {
				// OIDC gate token expired or invalid - user must re-authenticate via IdP
				return err('oidcTokenExpired');
			}
			const errorMsg = e?.response?.data?.error;
			if (errorMsg === 'invite_required') return err('inviteRequired');
			if (errorMsg === 'invite_invalid') return err('inviteInvalid');
			return err('passkeySignupFinishFailedServerError');
		}
	}, [authServer, authTokens, authedRequest, setSession, updatePrivateDataEtag, privateDataManager]);

	const addEventListener = useCallback((type: ApiEventType, listener: EventListener, options?: boolean | AddEventListenerOptions): void => {
		events.addEventListener(type, listener, options);
	}, []);

	const removeEventListener = useCallback((type: ApiEventType, listener: EventListener, options?: boolean | EventListenerOptions): void => {
		events.removeEventListener(type, listener, options);
	}, []);

	const stableUseClearOnClearSession = useMemo(() => {
		return function useClearOnClearSession<T>(storageHandle: UseStorageHandle<T>): UseStorageHandle<T> {
			const [, , clearHandle] = storageHandle;

			useEffect(() => {
				const listener = () => clearHandle();
				events.addEventListener(CLEAR_SESSION_EVENT, listener);
				return () => {
					events.removeEventListener(CLEAR_SESSION_EVENT, listener);
				};
			}, [clearHandle]);

			return storageHandle;
		};
	}, []);


	const memoizedApi = useMemo(() => ({
		del,
		get,
		getExternalEntity,
		post,

		updateShowWelcome,
		updateShowLabelSecurityKey,

		getSession,
		isLoggedIn,
		clearSession,

		getAllVerifiers,
		getAllPresentations,
		initiatePresentationExchange,
		authTokens,

		loginWebauthn,
		signupWebauthn,
		updatePrivateData,
		updatePrivateDataEtag,

		addEventListener,
		removeEventListener,

		syncPrivateData,
	}), [
		del,
		get,
		getExternalEntity,
		post,

		updateShowWelcome,
		updateShowLabelSecurityKey,

		getSession,
		isLoggedIn,
		clearSession,

		getAllVerifiers,
		getAllPresentations,
		initiatePresentationExchange,
		authTokens,

		loginWebauthn,
		signupWebauthn,
		updatePrivateData,
		updatePrivateDataEtag,

		addEventListener,
		removeEventListener,

		syncPrivateData,
	]);

	return {
		...memoizedApi,
		useClearOnClearSession: stableUseClearOnClearSession,
	};
}

/**
 * Helper hook to create a set of request functions that automatically include
 * the appropriate authorization headers for the given token kind.
 */
export function useTokenRequest(
	authTokens: AuthTokens,
	tokenKind: keyof typeof AuthTokens.MANIFEST,
	getPrivateDataEtag?: () => string,
) {
	const authHeaders = useCallback(async (
		headers: Record<string, string> = {},
	): Promise<Record<string, string>> => {
		const tenantId = getTenantFromUrlPath() || 'default';
		const token = await authTokens.ensureToken(tokenKind);
		return {
			'X-Tenant-ID': tenantId,
			...headers,
			Authorization: `Bearer ${token.token()}`,
		};
	}, [authTokens, tokenKind]);

	const mutationHeaders = useCallback(async (
		headers: Record<string, string> = {},
	): Promise<Record<string, string>> => {
		const etag = getPrivateDataEtag?.();
		return {
			...(etag ? { 'X-Private-Data-If-Match': etag } : {}),
			...(await authHeaders(headers)),
		};
	}, [authHeaders, getPrivateDataEtag]);

	const withTokenRejection = useCallback(async <T>(send: () => Promise<T>): Promise<T> => {
		const tryRequest = async (send: () => Promise<T>) => {
			try {
				return await send();
			} catch (e) {
				if (
					e?.response?.status !== 401 ||
					e?.response?.data?.error !== 'Invalid token'
				) throw e;

				const shouldRetry = authTokens.registerTokenRejection(tokenKind);
				if (!shouldRetry) {
					// Threshold crossed
					throw e;
				}

				// retry with fresh token
				return await tryRequest(send);
			}
		}

		return tryRequest(send);
	}, [authTokens, tokenKind]);

	const get = useCallback(async (
		path: string,
		headers: Record<string, string> = {},
	): Promise<AxiosResponse> => withTokenRejection(async () => {
		return axios.get(`${walletBackendUrl}${path}`, {
			headers: await authHeaders(headers),
			withCredentials: true,
			validateStatus: status => (status >= 200 && status < 300) || status === 304,
			transformResponse: transformTaggedResponse,
		});
	}), [withTokenRejection, authHeaders]);

	const post = useCallback(async (
		path: string,
		body: object,
		headers: Record<string, string> = {},
	): Promise<AxiosResponse> => withTokenRejection(async () => {
		try {
			return await axios.post(`${walletBackendUrl}${path}`, body, {
				headers: { 'Content-Type': 'application/json', ...(await mutationHeaders(headers)) },
				withCredentials: true,
				transformRequest: (data) => jsonStringifyTaggedBinary(data),
				transformResponse: transformTaggedResponse,
			});
		} catch (e: any) {
			if (e?.response?.status === 412 && (e?.response?.headers ?? {})['x-private-data-etag']) {
				return Promise.reject({ cause: 'x-private-data-etag' });
			}
			throw e;
		}
	}), [withTokenRejection, mutationHeaders]);

	const del = useCallback(async (
		path: string,
		headers: Record<string, string> = {},
	): Promise<AxiosResponse> => withTokenRejection(async () => {
		try {
			return await axios.delete(`${walletBackendUrl}${path}`, {
				headers: await mutationHeaders(headers),
				withCredentials: true,
				transformResponse: transformTaggedResponse,
			});
		} catch (e: any) {
			if (e?.response?.status === 412 && (e?.response?.headers ?? {})['x-private-data-etag']) {
				return Promise.reject({ cause: 'x-private-data-etag' });
			}
			throw e;
		}
	}), [withTokenRejection, mutationHeaders]);

	const put = useCallback(async (
		path: string,
		body: Uint8Array,
		headers: Record<string, string> = {},
	): Promise<AxiosResponse> => withTokenRejection(async () => {
		return axios.put(`${walletBackendUrl}${path}`, body, {
			headers: { 'Content-Type': 'application/octet-stream', ...(await authHeaders(headers)) },
			withCredentials: true,
			transformResponse: transformTaggedResponse,
		});
	}), [withTokenRejection, authHeaders]);

	return useMemo(() => ({ get, post, put, del }), [get, post, put, del]);
}
