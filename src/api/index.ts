import axios, { AxiosResponse } from 'axios';
import { ok, err, Result } from '@sirosfoundation/result';

import * as config from '../config';
import { logger } from '../logger';
import { jsonStringifyTaggedBinary, transformTaggedResponse } from '@/lib/utils';
import { getPrfKey, initPrf, makeAssertionPrfExtensionInputs } from '@/lib/utils/prf';
import { UserId, Verifier } from './types';
import { useEffect, useCallback, useMemo, useRef } from 'react';
import { UseStorageHandle, useClearStorages, useSessionStorage } from '../hooks/useStorage';
import { addItem, getItem, EXCLUDED_INDEXEDDB_PATHS } from '../indexedDB';
import { loginWebAuthnBeginOffline } from './LocalAuthentication';
import { passkeyUserName, withAuthenticatorAttachmentFromHints, withHintsFromAllowCredentials } from '@/lib/utils/webauthn';
import { getTenantFromUrlPath, setStoredTenant, clearStoredTenant } from '../lib/tenant';
import { clearOIDCState } from '../lib/oidc';
import { AuthTokens } from '@/lib/auth';
import { useAuthServerClient } from '@/hooks/useAuthServerClient';
import { UnsupportedSchemaVersionError } from '../services/WalletStateSchemaCommon';
import { type PasskeyPrf, type PrivateData, type ServerPrivateData } from '@/lib/private-data';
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
	| 'accountCreatedLoginRequired'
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
		promptForPrfRetry: () => Promise<boolean | AbortSignal>,
		webauthnHints: string[],
		retryFrom?: SignupWebauthnRetryParams,
		tenantId?: string,
		inviteCode?: string,
		oidcIdToken?: string,
		tenantDisplayName?: string,
	): Promise<Result<void, SignupWebauthnError>>,

	updateShowWelcome(showWelcome: boolean): void,
	updateShowLabelSecurityKey(show: boolean): void,

	addEventListener(type: ApiEventType, listener: EventListener, options?: boolean | AddEventListenerOptions): void,
	removeEventListener(type: ApiEventType, listener: EventListener, options?: boolean | EventListenerOptions): void,
	/** Register a storage hook handle to be cleared when `useApi().clearSession()` is invoked. */
	useClearOnClearSession<T>(storageHandle: UseStorageHandle<T>): UseStorageHandle<T>,
}

export type UseApiProps = {
	isOnline: boolean;
	authTokens: AuthTokens;
	privateData: PrivateData;
}

export function useApi({
	isOnline: isOnlineProp = true,
	authTokens,
	privateData,
}: UseApiProps): BackendApi {
	const isOnline = useMemo(() => isOnlineProp === null ? true : isOnlineProp, [isOnlineProp]);
	const authServer = useAuthServerClient();
	const tenantId = getTenantFromUrlPath() ?? 'default';
	const [sessionState, setSessionState, clearSessionState] = useSessionStorage<SessionState | null>(SESSION_STATE_KEY, null);

	const authedRequest = useTokenRequest(authTokens, 'backend');
	const anonRequest = useTokenRequest(authTokens, 'anonymous');

	const clearSessionStorage = useClearStorages(clearSessionState);

	// Define clearSession early so it can be used by token refresh config
	const clearSession = useCallback(async (): Promise<void> => {
		events.dispatchEvent(new CustomEvent<ClearSessionEvent>(CLEAR_SESSION_EVENT));
		// Before the server logout: deleting the permit needs a valid token.
		try {
			await privateData.close();
		} catch (e) {
			logger.error('Failed to close private data', e);
		}
		try {
			await authServer.logout(tenantId ?? 'default');
		} catch (e) {
			logger.error('Failed to clear server session', e);
		}
		clearSessionStorage();
		authTokens.clear();
		clearStoredTenant(); // Clear tenant on logout
		clearOIDCState('registration'); // Clear OIDC gate tokens on logout
		clearOIDCState('login');
	}, [authServer, authTokens, clearSessionStorage, tenantId, privateData]);

	// Stable ref for clearSession to avoid stale closures in token refresh
	const clearSessionRef = useRef<() => Promise<void>>(clearSession);

	useEffect(() => {
		clearSessionRef.current = clearSession;
	}, [clearSession]);

	/**
	 * Ends a login the backend accepted but this device could not finish, so
	 * that no session is left half open. Keeps the OIDC gate tokens,
	 * which a retry needs.
	 */
	const abandonLogin = useCallback(async (): Promise<void> => {
		// Before the server logout: deleting the permit needs a valid token.
		try {
			await privateData.close();
		} catch (e) {
			logger.error('Failed to close private data', e);
		}

		try {
			await authServer.logout(tenantId ?? 'default');
		} catch (e) {
			logger.error('Failed to clear server session', e);
		}

		authTokens.clear();
	}, [authServer, authTokens, tenantId, privateData]);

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
		promptForPrfRetry: () => Promise<boolean | AbortSignal>,
		webauthnHints: string[],
		userId: string | undefined,
		urlTenantId?: string,
		oidcIdToken?: string
	): Promise<Result<void, LoginWebauthnError>> => {
		// Set once a step leaves a session behind that a failure must end.
		let loginStarted = false;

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

			// Finish the ceremony and fetch the server copy. Offline there is no
			// server copy, and the account details come from the known user.
			let userRecord: any;
			let serverCopy: ServerPrivateData | null = null;

			if (isOnline) {
				const finishResult = await authServer.loginFinish(
					beginData.challengeId!,
					credential,
					loginTenantId,
					oidcIdToken,
				);
				loginStarted = true;
				await authTokens.forceRefreshBackendToken();
				const privateDataResp = await authedRequest.get('/user/session/private-data');
				serverCopy = {
					data: privateDataResp.data.privateData,
					etag: privateDataResp.headers['x-private-data-etag'] ?? null,
				};
				userRecord = {
					uuid: finishResult.uuid,
					displayName: finishResult.displayName,
					tenantId: finishResult.tenantId,
					tenantDisplayName: finishResult.tenantDisplayName,
				};
			} else {
				const offlineUserId = UserId.fromUserHandle(response.userHandle).id;
				const knownUser = getKnownUser(window.localStorage, offlineUserId);
				if (!knownUser) throw new Error('No known user to log in with offline');
				userRecord = {
					uuid: knownUser.userId,
					displayName: knownUser.displayName,
					tenantId: knownUser.tenant?.id,
					tenantDisplayName: knownUser.tenant?.displayName,
				};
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
				lastUsedAt: Date.now(),
			});

			const passkeys = await privateData.passkeysForPrompt(userRecord.uuid);
			let passkey: PasskeyPrf | null = null;
			await getPrfKey(
				passkeys,
				credential,
				promptForPrfRetry,
				async (credentialId, prfInput, prfOutput) => {
					passkey = { credentialId, prfInput, prfOutput };
				},
			);
			if (!passkey) throw new Error('No PRF output from the passkey');

			// Offline, opening is the first step that leaves a session behind.
			loginStarted = true;

			await privateData.open(userRecord.uuid, passkey, serverCopy);

			// Store the tenant from response, falling back to 'default' if not provided
			// This ensures we always have a valid tenant context
			const tenantToStore = userRecord.tenantId ?? 'default';
			setStoredTenant(tenantToStore);

			await setSession(userRecord, credential, 'login');
			return ok.EMPTY;

		} catch (e) {
			logger.error("Login failed", e);
			if (loginStarted) await abandonLogin();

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
	}, [authServer, authTokens, authedRequest, setSession, isOnline, privateData, abandonLogin]);

	const signupWebauthn = useCallback(async (
		name: string,
		promptForPrfRetry: () => Promise<boolean | AbortSignal>,
		webauthnHints: string[],
		retryFrom?: SignupWebauthnRetryParams,
		tenantId?: string,
		inviteCode?: string,
		oidcIdToken?: string,
		tenantDisplayName?: string,
	): Promise<Result<void, SignupWebauthnError>> => {
		// Registration uses the global endpoint with tenantId in request body
		// This ensures the passkey's userHandle encodes the tenant for proper isolation
		const storedTenant = tenantId || getTenantFromUrlPath();
		const userName = passkeyUserName(name, tenantDisplayName);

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
							name: userName,
							displayName: userName,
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
					let passkey: PasskeyPrf | null = null;
					await initPrf(
						credential,
						prfSalt,
						promptForPrfRetry,
						async (credentialId, prfInput, prfOutput) => {
							passkey = { credentialId, prfInput, prfOutput };
						},
					);
					if (!passkey) throw new Error('No PRF output from the passkey');

					const registration = await privateData.prepare(
						UserId.fromUserHandle(beginData.createOptions.publicKey.user.id).id,
						passkey,
					);

					let registered = false;

					try {
						const finishResult = await authServer.registerFinish(
							beginData.challengeId,
							credential,
							name,
							registration.initialData,
							registration.firstStep,
							storedTenant,
							oidcIdToken,
						);
						registered = true;
						await authTokens.forceRefreshBackendToken();

						// Store the tenant from the response, falling back to 'default' if not provided
						// This ensures we always have a valid tenant context
						const tenantToStore = finishResult.tenantId ?? 'default';
						setStoredTenant(tenantToStore);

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
							lastUsedAt: Date.now(),
						});

						await privateData.activate(finishResult.uuid);

						await setSession(
							{
								uuid: finishResult.uuid,
								displayName: finishResult.displayName,
								tenantId: finishResult.tenantId,
							},
							credential,
							'signup',
						);
						return ok.EMPTY;

					} catch (e) {
						// The account exists, so signing up again would create a
						// second one. Logging in finishes the setup instead.
						if (registered) {
							logger.error('Signup failed after registration', e);
							await abandonLogin();
							return err('accountCreatedLoginRequired');
						}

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
	}, [authServer, authTokens, setSession, privateData, abandonLogin]);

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

		addEventListener,
		removeEventListener,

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

		addEventListener,
		removeEventListener,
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
		return axios.post(`${walletBackendUrl}${path}`, body, {
			headers: { 'Content-Type': 'application/json', ...(await authHeaders(headers)) },
			withCredentials: true,
			transformRequest: (data) => jsonStringifyTaggedBinary(data),
			transformResponse: transformTaggedResponse,
		});
	}), [withTokenRejection, authHeaders]);

	const del = useCallback(async (
		path: string,
		headers: Record<string, string> = {},
	): Promise<AxiosResponse> => withTokenRejection(async () => {
		return axios.delete(`${walletBackendUrl}${path}`, {
			headers: await authHeaders(headers),
			withCredentials: true,
			transformResponse: transformTaggedResponse,
		});
	}), [withTokenRejection, authHeaders]);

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
