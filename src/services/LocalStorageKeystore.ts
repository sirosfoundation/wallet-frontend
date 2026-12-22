import { useCallback, useEffect, useState, useMemo, useRef } from "react";
import { useNavigate } from 'react-router';
import * as jose from 'jose';
import { ok, err, type Result } from '@sirosfoundation/result';
import * as config from "../config";
import { useClearStorages, useLocalStorage, useSessionStorage } from "../hooks/useStorage";
import { fromBase64Url, jsonStringifyTaggedBinary, toBase64Url } from '@/lib/utils';
import { useIndexedDb } from "../hooks/useIndexedDb";
import { useOnUserInactivity } from "../hooks/useOnUserInactivity";
import { logger } from "../logger";

import * as keystore from "./keystore";
import type { AsymmetricEncryptedContainer, AsymmetricEncryptedContainerKeys, EncryptedContainer, OpenedContainer, PrivateData, UnlockSuccess, WebauthnPrfEncryptionKeyInfo, WebauthnPrfSaltInfo, WrappedKeyInfo } from "./keystore";
import { MDoc } from "@auth0/mdl";
import { WalletStateUtils } from "./WalletStateUtils";
import { addAlterSettingsEvent, addDeleteCredentialEvent, addDeleteCredentialIssuanceSessionEvent, addDeleteKeypairEvent, addDeletePresentationEvent, addNewCredentialEvent, addNewKeypairEvent, addNewPresentationEvent, addSaveCredentialIssuanceSessionEvent, CurrentSchema, foldOldEventsIntoBaseState, foldState, mergeEventHistories } from "./WalletStateSchema";
import { UserId } from "@/api/types";
import { getItem } from "@/indexedDB";
import { UnsupportedSchemaVersionError, WalletStateContainerGeneric } from "./WalletStateSchemaCommon";
import { ExportedWscdContainer, WscdContainer } from "@/lib/wscd-manager";
import { useErrorBoundary } from "react-error-boundary";
import { buildTenantRoutePath, getTenantFromUrlPath } from "@/lib/tenant";

type WalletState = CurrentSchema.WalletState;
type WalletStateCredential = CurrentSchema.WalletStateCredential;
type WalletStateCredentialIssuanceSession = CurrentSchema.WalletStateCredentialIssuanceSession;
type WalletStatePresentation = CurrentSchema.WalletStatePresentation;
type WalletStateSettings = CurrentSchema.WalletStateSettings;

type CommittedWallet = { account: string; epoch: number; state: WalletState };
let nextEpoch = 0;

type UserData = {
	displayName: string;
	userHandle: Uint8Array;
}

export type CachedUser = {
	displayName: string;

	// Authenticator may return `userHandle: null` when authenticating with
	// non-empty `allowCredentials` (which we do when evaluating PRF), but the
	// backend requires the user handle during login (which we do simultaneously
	// with PRF evaluation for cached credentials)
	userHandleB64u: string;

	prfKeys: WebauthnPrfSaltInfo[];

	// Tenant metadata from backend response (populated on login/signup)
	// Legacy users without this field derive tenant ID from userHandleB64u
	tenant?: {
		id: string;           // e.g., "company-a" or "default"
		displayName?: string; // e.g., "Company A Inc." (from backend)
	};
}

export enum KeystoreEvent {
	/** This event should be propagated to needed tabs which must clean SessionStorage. */
	CloseSessionTabLocal = 'keystore.closeSessionTabLocal',
}

export type CommitCallback = () => Promise<void>;

export const SESSION_USER_HANDLE_KEY = 'userHandle';
export const SESSION_MAIN_KEY_KEY = 'mainKey';
/**
 * @deprecated Replaced by ActiveTabLock.
 */
export const SESSION_TAB_ID_KEY = 'tabId';

export interface LocalStorageKeystore {
	isOpen(): boolean,
	verifyPasskey(signal: AbortSignal): Promise<void>,
	close(): Promise<void>,

	initPrf(
		credential: PublicKeyCredential,
		prfSalt: Uint8Array,
		promptForPrfRetry: () => Promise<boolean | AbortSignal>,
		user: UserData,
	): Promise<EncryptedContainer>,
	addPrf(
		credential: PublicKeyCredential,
		promptForPrfRetry: () => Promise<boolean | AbortSignal>,
	): Promise<[EncryptedContainer, CommitCallback]>,
	deletePrf(credentialId: Uint8Array): [EncryptedContainer, CommitCallback],
	unlockPrf(
		privateData: EncryptedContainer,
		credential: PublicKeyCredential,
		promptForPrfRetry: () => Promise<boolean | AbortSignal>,
		user: CachedUser | UserData,
	): Promise<[EncryptedContainer, CommitCallback] | null>,
	getPrfKeyInfo(id: BufferSource): WebauthnPrfEncryptionKeyInfo,
	getPrfKeyFromSession(
		promptForPrfRetry: () => Promise<boolean | AbortSignal>,
	): Promise<[CryptoKey, WrappedKeyInfo]>,
	upgradePrfKey(prfKeyInfo: WebauthnPrfEncryptionKeyInfo, promptForPrfRetry: () => Promise<boolean | AbortSignal>): Promise<[EncryptedContainer, CommitCallback]>,
	getCachedUsers(): CachedUser[],
	forgetCachedUser(user: CachedUser): void,
	updateCachedUserDisplayName(userHandleB64u: string, displayName: string): void,
	updateCachedUserTenant(userHandleB64u: string, tenant: { id: string; displayName?: string }): void,
	getUserHandleB64u(): string | null,
	/**
	 * @deprecated in favor of WscdManagerClient.signSdJwtPresentation().
	 *             Will be removed in a future release.
	 */
	signJwtPresentation(nonce: string, audience: string, verifiableCredentials: any[], transactionDataResponseParams?: { transaction_data_hashes: string[], transaction_data_hashes_alg: string[] }): Promise<{ vpjwt: string }>,
	/**
	 * @deprecated in favor of WscdManagerClient.generateOpenid4vciProofs().
	 *             Will be removed in a future release.
	 */
	generateOpenid4vciProofs(requests: { nonce: string, audience: string, issuer: string }[]): Promise<[
		{ proof_jwts: string[] },
		AsymmetricEncryptedContainer,
		CommitCallback,
	]>,
	/**
	 * @deprecated in favor of WscdManagerClient.generateKeypairs().
	 *             Will be removed in a future release.
	 */
	generateKeypairs(n: number): Promise<[
		{ keypairs: keystore.CredentialKeyPair[] },
		AsymmetricEncryptedContainer,
		CommitCallback,
	]>,
	/**
	 * @deprecated in favor of WscdManagerClient.generateDeviceResponse().
	 *             Will be removed in a future release.
	 */
	generateDeviceResponse(
		mdocCredential: MDoc, presentationDefinition: any,
		nonce: string, clientId: string, responseUri: string,
		verifierJwkThumbprint: string | null,
	): Promise<{ deviceResponseMDoc: MDoc }>,
	/**
	 * @deprecated in favor of WscdManagerClient.generateDeviceResponseForDCAPI().
	 *             Will be removed in a future release.
	 */
	generateDeviceResponseForDCAPI(
		mdocCredential: MDoc, presentationDefinition: any,
		nonce: string, origin: string, jwkThumbprint: string | null
	): Promise<{ deviceResponseMDoc: MDoc }>,
	/**
	 * @deprecated in favor of WscdManagerClient.generateDeviceResponseWithProximity().
	 *             Will be removed in a future release.
	 */
	generateDeviceResponseWithProximity(mdocCredential: MDoc, presentationDefinition: any, sessionTranscriptBytes: any): Promise<{ deviceResponseMDoc: MDoc }>,

	getCalculatedWalletState(): WalletState | null,
	/** Identity of this unlock. Earlier handles expire even when the same account signs back in. */
	getWalletSession(): number | null,
	addCredentials(credentials: { data: string, format: string, kid: string, batchId: number, credentialIssuerIdentifier: string, credentialConfigurationId: string, instanceId: number, credentialId?: number }[]): Promise<[
		{},
		AsymmetricEncryptedContainer,
		CommitCallback,
	]>,
	deleteCredentialsByBatchId(batchId: number): Promise<[
		{},
		AsymmetricEncryptedContainer,
		CommitCallback,
	]>,
	getAllCredentials(): Promise<WalletStateCredential[] | null>,
	addPresentations(presentations: { transactionId: number, data: string, usedCredentialIds: number[], audience: string, }[]): Promise<[
		{},
		AsymmetricEncryptedContainer,
		CommitCallback,
	]>,
	getAllPresentations(): Promise<WalletStatePresentation[] | null>,
	saveCredentialIssuanceSessions(newIssuanceSessions: WalletStateCredentialIssuanceSession[], deletedSessions: number[]): Promise<[
		{},
		AsymmetricEncryptedContainer,
		CommitCallback,
	]>,
	getCredentialIssuanceSessionByState(state: string): Promise<WalletStateCredentialIssuanceSession | null>,
	alterSettings(settings: WalletStateSettings): Promise<[
		{},
		AsymmetricEncryptedContainer,
		CommitCallback,
	]>,
	/**
	 * Sync with remote private data without requiring re-authentication.
	 * Uses the existing mainKey to decrypt remote data and merges it with local data.
	 * @param remotePrivateDataRaw - Raw private data bytes from the server
	 */
	syncWithRemoteData(remotePrivateDataRaw: Uint8Array): Promise<Result<AsymmetricEncryptedContainer, 'keystoreNotOpen' | 'mergeFailed' | 'unsupportedVersion'>>,
	/**
	 * Softkey only: raw private keys leave the keystore because there is no secure element yet.
	 * Isolated plugins (fido2/r2ps/native) must never export `d`.
	 */
	exportToWscdContainer(): Promise<WscdContainer>,
	importFromWscdContainer(container: ExportedWscdContainer): Promise<[
		{},
		AsymmetricEncryptedContainer,
		CommitCallback,
	]>
}

/** A stateful wrapper around the keystore module, storing state in the browser's localStorage and sessionStorage. */
export function useLocalStorageKeystore(eventTarget: EventTarget): LocalStorageKeystore {
	const { showBoundary } = useErrorBoundary();
	const [cachedUsers, setCachedUsers,] = useLocalStorage<CachedUser[]>("cachedUsers", []);
	const [privateData, setPrivateDataState] = useState<EncryptedContainer | null>(null);
	const privateDataRef = useRef<EncryptedContainer | null>(null);

	const [globalUserHandleB64u, setGlobalUserHandleB64u, clearGlobalUserHandleB64u] = useLocalStorage<string | null>("userHandle", null);
	const [userHandleB64u, setUserHandleB64u, clearUserHandleB64u] = useSessionStorage<string | null>(SESSION_USER_HANDLE_KEY, null);

	// A unique id for each logged in tab
	/**
	 * @deprecated Replaced by ActiveTabLock.
	 */
	const [globalTabId, setGlobalTabId, clearGlobalTabId] = useLocalStorage<string | null>("globalTabId", null);
	/**
	 * @deprecated Replaced by ActiveTabLock.
	 */
	const [tabId, setTabId, clearTabId] = useSessionStorage<string | null>(SESSION_TAB_ID_KEY, null);

	const [mainKey, setMainKeyStorage, clearMainKey] = useSessionStorage<BufferSource | null>(SESSION_MAIN_KEY_KEY, null);
	const mainKeyRef = useRef<BufferSource | null>(null);
	// Render on each commit without retaining old decrypted snapshots in callbacks.
	// Readers follow the latest commit only for the unlock in which they started.
	const [published, renderWalletState] = useState<{ epoch: number } | null>(null);
	const committedState = useRef<CommittedWallet | null>(null);
	const session = useRef(0);
	const setCalculatedWalletState = useCallback((account: string, state: WalletState) => {
		committedState.current = { account, state, epoch: session.current };
		renderWalletState({ epoch: session.current });
	}, []);
	const expireSession = useCallback(() => {
		session.current = ++nextEpoch;
		committedState.current = null;
	}, []);
	useEffect(() => expireSession, [expireSession]);
	const forgetWallet = useCallback(() => {
		expireSession();
		mainKeyRef.current = null;
		renderWalletState(null);
	}, [expireSession]);
	const clearSessionStorage = useClearStorages(clearUserHandleB64u, clearMainKey, clearTabId);

	const navigate = useNavigate();

	useEffect(() => {
		privateDataRef.current = privateData;
	}, [privateData]);

	useEffect(() => {
		mainKeyRef.current = mainKey;
	}, [mainKey]);

	const setPrivateData = useCallback((newPrivateData: EncryptedContainer | null) => {
		privateDataRef.current = newPrivateData;
		setPrivateDataState(newPrivateData);
	}, []);

	const setMainKey = useCallback((newMainKey: BufferSource | null) => {
		mainKeyRef.current = newMainKey;
		setMainKeyStorage(newMainKey);
}, [setMainKeyStorage]);

	const idb = useIndexedDb("wallet-frontend", 3, useCallback((db, prevVersion, newVersion) => {
		if (prevVersion < 1) {
			const objectStore = db.createObjectStore("keys", { keyPath: "id" });
			objectStore.createIndex("id", "id", { unique: true });
		}
		if (prevVersion < 2) {
			if (db.objectStoreNames.contains("keys")) {
				db.deleteObjectStore("keys");
			}
		}

		if (prevVersion < 3) {
			db.createObjectStore("privateData", { keyPath: "userHandle" });
		}
	}, []));

	const readPrivateDataFromIdb = useCallback(async (userHandleB64u: string): Promise<EncryptedContainer | null> => {
		const result = await idb.read(['privateData'], (tx) => {
			const store = tx.objectStore("privateData");
			return store.get(userHandleB64u);
		});
		return result ? result.content : null;
	}, [idb]);

	useEffect(() => {
		if (userHandleB64u) {
			const owner = session.current;
			let active = true;
			void readPrivateDataFromIdb(userHandleB64u).then(val => {
				if (val && active && owner === session.current) setPrivateData(val);
			});
			return () => { active = false; };
		}
	}, [userHandleB64u, readPrivateDataFromIdb, setPrivateData]);


	const writePrivateDataOnIdb = useCallback(async (privateData: EncryptedContainer | null, userHandleB64u: string) => {
		if (!userHandleB64u) {
			return;
		}
		await idb.write(["privateData"], (tx) => {
			const store = tx.objectStore("privateData");
			return store.put({ userHandle: userHandleB64u, content: privateData });
		})
	}, [idb]);

	const clearPrivateData = useCallback(async (userHandleB64u: string) => {
		setPrivateData(null);
		await writePrivateDataOnIdb(null, userHandleB64u);
	}, [writePrivateDataOnIdb, setPrivateData]);

	const closeSessionTabLocal = useCallback(
		async (): Promise<void> => {
			forgetWallet();
			setPrivateData(null);
			eventTarget.dispatchEvent(new CustomEvent(KeystoreEvent.CloseSessionTabLocal));
			clearSessionStorage();
		},
		[clearSessionStorage, eventTarget, forgetWallet, setPrivateData],
	);

	const close = useCallback(
		async (): Promise<void> => {
			logger.debug('Keystore Close');
			forgetWallet();
			await clearPrivateData(userHandleB64u);
			await idb.destroy();
			clearGlobalUserHandleB64u();
			clearGlobalTabId();
		},
		[idb, clearGlobalUserHandleB64u, clearGlobalTabId, clearPrivateData, forgetWallet, userHandleB64u],
	);

	const isKeystoreOpen = useCallback((): false | [EncryptedContainer, BufferSource] => {
		const pd = privateDataRef.current === undefined ? privateData : privateDataRef.current;
		const mk = mainKeyRef.current === undefined ? mainKey : mainKeyRef.current;
		if (pd && mk) {
			return [pd, mk];
		}

		return false;
	}, [privateData, mainKey]);

	const currentWallet = useCallback(() => {
		const current = committedState.current;
		return current && current.account === userHandleB64u && current.epoch === published?.epoch &&
			current.epoch === session.current && isKeystoreOpen() ? current : null;
	}, [userHandleB64u, published, isKeystoreOpen]);
	const getWalletSession = useCallback(() => currentWallet()?.epoch ?? null, [currentWallet]);
	const getCalculatedWalletState = useCallback(() => currentWallet()?.state ?? null, [currentWallet]);

	const assertKeystoreOpen = useCallback(async (): Promise<[EncryptedContainer, CryptoKey]> => {
		const openedKeystore = isKeystoreOpen();
		if (openedKeystore) {
			const [pd, mk] = openedKeystore;
			return [pd, await keystore.importMainKey(mk)];
		}
		throw new Error("Key store is closed.", { cause: 'keystore_closed' });
	}, [isKeystoreOpen]);

	useOnUserInactivity(close, config.INACTIVE_LOGOUT_MILLIS);

	useEffect(
		() => {
			if (privateData && userHandleB64u && (userHandleB64u === globalUserHandleB64u)) {
				// When PRF keys are added, deleted or edited in any tab,
				// propagate changes to cached users
				setCachedUsers((cachedUsers) => cachedUsers.map((cu) => {
					if (cu.userHandleB64u === userHandleB64u) {
						return {
							...cu,
							prfKeys: privateData.prfKeys.map((keyInfo) => ({
								credentialId: keyInfo.credentialId,
								transports: keyInfo.transports,
								prfSalt: keyInfo.prfSalt,
							})),
						};
					} else {
						return cu;
					}
				}));
			}
		},
		[closeSessionTabLocal, privateData, userHandleB64u, globalUserHandleB64u, setCachedUsers],
	);

	/**
	 * @deprecated Replaced by ActiveTabLock.
	 */
	useEffect(
		() => {
			if (tabId && globalTabId && (tabId !== globalTabId)) {
				// When user logs in in any tab, log out in all other tabs
				closeSessionTabLocal();
			}
		},
		[closeSessionTabLocal, tabId, globalTabId],
	);

	useEffect(() => {
		const owner = session.current;
		const checkPrivateData = async () => {
			// Only run cleanup when this tab actually has a local session. While a
			// login is in progress the server session cookie already exists but
			// globalUserHandleB64u is not set yet. bailing out here prevents this
			// effect from logging the user out immediately after login.
			if (!userHandleB64u) {
				return;
			}

			if (userHandleB64u !== globalUserHandleB64u) {
				closeSessionTabLocal();
				return;
			}

			const privateData = await readPrivateDataFromIdb(globalUserHandleB64u);
			if (!privateData && owner === session.current) {
				closeSessionTabLocal();
			}
		};

		checkPrivateData();
	}, [closeSessionTabLocal, userHandleB64u, globalUserHandleB64u, readPrivateDataFromIdb]);

	const openPrivateData = useCallback(async (): Promise<[PrivateData, CryptoKey, WalletState]> => {
		if (!currentWallet()) throw new Error("Wallet session ended");
		const [privateData, mainKey] = await assertKeystoreOpen();
		try {
			return await keystore.openPrivateData(mainKey, privateData);
		} catch (err) {
			// Only a stale main key can be fixed by re-authenticating.
			if (err instanceof jose.errors.JWEDecryptionFailed) {
				logger.debug("Navigating to login-state to handle JWE decryption failure");
				const queryParams = new URLSearchParams(window.location.search);
				queryParams.delete('user');
				queryParams.delete('sync');
				queryParams.append('user', userHandleB64u);
				queryParams.append('sync', 'fail');
				navigate(`${window.location.pathname}?${queryParams.toString()}`, { replace: true });
			} else {
				showBoundary(err);
			}
			throw err;
		}
	}, [assertKeystoreOpen, currentWallet, navigate, userHandleB64u, showBoundary]);

	// A lock or new login during encryption or IndexedDB I/O invalidates the pending commit.
	const commitWallet = useCallback(async (
		owner: number, account: string, encrypted: EncryptedContainer, key: CryptoKey, state: WalletState,
	) => {
		const exported = await keystore.exportMainKey(key);
		if (!account || owner !== session.current) throw new Error('Wallet session ended');
		await writePrivateDataOnIdb(encrypted, account);
		if (owner !== session.current) throw new Error('Wallet session ended');
		setPrivateData(encrypted);
		setMainKey(exported);
		setCalculatedWalletState(account, state);
	}, [setPrivateData, setMainKey, setCalculatedWalletState, writePrivateDataOnIdb]);

	const editPrivateData = useCallback(async <T>(
		action: (container: OpenedContainer) => Promise<[T, OpenedContainer]>,
	): Promise<[T, AsymmetricEncryptedContainer, CommitCallback]> => {
		const owner = getWalletSession();
		if (owner === null) throw new Error("Wallet session ended");
		const [privateData, mainKey] = await assertKeystoreOpen();
		const [result, [newPrivateData, newMainKey]] = await action(
			[
				keystore.assertAsymmetricEncryptedContainer(privateData),
				mainKey,
			],
		);
		// after private data update, the calculated wallet state must be re-computed
		const [, , newCalculatedWalletState] = await keystore.openPrivateData(newMainKey, newPrivateData);
		return [
			result,
			newPrivateData,
			() => commitWallet(owner, userHandleB64u, newPrivateData, newMainKey, newCalculatedWalletState),
		];
	}, [commitWallet, assertKeystoreOpen, userHandleB64u, getWalletSession]);

	const finishUnlock = useCallback(async (
		unlockSuccess: UnlockSuccess,
		user: CachedUser | UserData | null,
		credential: PublicKeyCredential | null,
		promptForPrfRetry: () => Promise<boolean | AbortSignal>,
	): Promise<keystore.EncryptedContainer> => {
		if (user) {
			const userHandleB64u = ("prfKeys" in user
				? user.userHandleB64u
				: toBase64Url(user.userHandle)
			);
			const owner = ++nextEpoch;
			session.current = owner;
			let newEncryptedContainer: keystore.EncryptedContainer;

			if (isKeystoreOpen() && committedState.current?.account === userHandleB64u) {
				const [localPrivateData, localMainKey] = await assertKeystoreOpen();
				const [remoteContainer, remoteMainKey,] = await keystore.openPrivateData(unlockSuccess.mainKey, unlockSuccess.privateData);
				const [localContainer, ,] = await keystore.openPrivateData(localMainKey, localPrivateData);
				const mergedContainer = await mergeEventHistories(remoteContainer, localContainer);
				const { newContainer } = await keystore.updateWalletState([
					keystore.assertAsymmetricEncryptedContainer(unlockSuccess.privateData),
					remoteMainKey,
				], mergedContainer as CurrentSchema.WalletStateContainer);
				const [newPrivateDataEncryptedContainer, newMainKey] = newContainer;
				newEncryptedContainer = newPrivateDataEncryptedContainer;
				const foldedState = foldState(mergedContainer as CurrentSchema.WalletStateContainer);
				await commitWallet(owner, userHandleB64u, newEncryptedContainer, newMainKey, foldedState);
			}
			else {
				async function mergeWithLocalEncryptedPrivateData(container: [EncryptedContainer, CryptoKey, WalletStateContainerGeneric]): Promise<[EncryptedContainer, CryptoKey, WalletStateContainerGeneric]> {
					const userId = UserId.fromUserHandle(fromBase64Url(userHandleB64u));
					const localUser = await getItem("users", userId.id);
					if (!localUser) {
						return container;
					}
					const localPrivateData: Uint8Array = localUser.privateData;
					const parsedLocalEncryptedPrivateData = await keystore.parsePrivateData(localPrivateData);
					const stringifiedLocalPrivateData = jsonStringifyTaggedBinary(localPrivateData);
					const stringifiedSerializedNewlyUnlockedPrivateData = jsonStringifyTaggedBinary(keystore.serializePrivateData(unlockSuccess.privateData));
					if (stringifiedLocalPrivateData !== stringifiedSerializedNewlyUnlockedPrivateData) { // local and remote are different
						// decryption of local is required
						const [unlockPrfResult,] = await keystore.unlockPrf(parsedLocalEncryptedPrivateData, credential, promptForPrfRetry);
						const { privateData, mainKey } = unlockPrfResult;
						const [localContainer, ,] = await keystore.openPrivateData(mainKey, privateData);
						const mergedContainer = await mergeEventHistories(unlockedContainer, localContainer);
						const { newContainer } = await keystore.updateWalletState([
							keystore.assertAsymmetricEncryptedContainer(unlockSuccess.privateData),
							unlockSuccess.mainKey,
						], mergedContainer as CurrentSchema.WalletStateContainer);
						const [newPrivateDataEncryptedContainer, newMainKey] = newContainer;
						return [newPrivateDataEncryptedContainer, newMainKey, mergedContainer];
					}
					return container;
				}
				const { privateData, mainKey } = unlockSuccess;
				const [unlockedContainer, ,] = await keystore.openPrivateData(mainKey, privateData);
				const [encryptedContainer, newMainKey, decryptedWalletState] = await mergeWithLocalEncryptedPrivateData([privateData, mainKey, unlockedContainer]);
				const foldedState = foldState(decryptedWalletState as CurrentSchema.WalletStateContainer);
				newEncryptedContainer = encryptedContainer;
				await commitWallet(owner, userHandleB64u, encryptedContainer, newMainKey, foldedState);
			}

			const newUser = ("prfKeys" in user
				? user
				: {
					displayName: user.displayName,
					userHandleB64u,
					prfKeys: [], // Placeholder - will be updated by useEffect above
				}
			);

			setUserHandleB64u(userHandleB64u);

			/**
			 * @deprecated Replaced by ActiveTabLock.
			 */
			const newTabId = tabId ?? WalletStateUtils.getRandomUint32().toString();
			setTabId(newTabId);
			setGlobalTabId(newTabId);

			// This must happen before setPrivateData in order to prevent the
			// useEffect updating cachedUsers from corrupting cache entries for other
			// users logged in in other tabs.
			setGlobalUserHandleB64u(userHandleB64u);

			setCachedUsers((cachedUsers) => {
				// Move most recently used user to front of list
				const otherUsers = (cachedUsers || []).filter((cu) => cu.userHandleB64u !== newUser.userHandleB64u);
				return [newUser, ...otherUsers];
			});

			return newEncryptedContainer;
		}
	}, [
		setUserHandleB64u,
		setGlobalUserHandleB64u,
		setCachedUsers,
		commitWallet,
		setTabId,
		setGlobalTabId,
		tabId,
		assertKeystoreOpen,
		isKeystoreOpen,
	]);


	useEffect(() => {
		// initialize calculated wallet state
		if (userHandleB64u && mainKey && privateData && published === null) {
			const owner = session.current;
			(async () => {
				try {
					const [pd, mk] = await assertKeystoreOpen();
					const [, , newCalculatedWalletState] = await keystore.openPrivateData(mk, pd);
					if (owner !== session.current || pd !== privateDataRef.current) return;
					session.current = ++nextEpoch;
					setCalculatedWalletState(userHandleB64u, newCalculatedWalletState);
				} catch (err) {
					if (owner !== session.current) return;
					logger.error("Failed to initialize wallet state after unlock");
					if (!(err instanceof jose.errors.JWEDecryptionFailed)) {
						showBoundary(err);
						return;
					}

					// Another tab re-keyed the stored data, so this tab's session key is stale.
					const queryParams = new URLSearchParams(window.location.search);
					queryParams.delete('user');
					queryParams.delete('sync');
					queryParams.append('user', userHandleB64u);
					const loginStatePath = buildTenantRoutePath(getTenantFromUrlPath() ?? undefined, 'login-state');
					closeSessionTabLocal();
					navigate(`${loginStatePath}?${queryParams.toString()}`, { replace: true });
				}
			})();
		}
	}, [mainKey, privateData, published, setCalculatedWalletState, assertKeystoreOpen, showBoundary, userHandleB64u, closeSessionTabLocal, navigate]);

	const init = useCallback(async (
		mainKey: CryptoKey,
		keyInfo: AsymmetricEncryptedContainerKeys,
		user: UserData,
	): Promise<EncryptedContainer> => {
		const owner = session.current;
		const unlocked = await keystore.init(mainKey, keyInfo);
		if (owner !== session.current) throw new Error("Wallet session ended");
		const privateData = await finishUnlock(unlocked, user, null, async () => false);
		return privateData;
	},
		[finishUnlock]
	);

	const initPrf = useCallback(
		async (
			credential: PublicKeyCredential,
			prfSalt: Uint8Array,
			promptForPrfRetry: () => Promise<boolean | AbortSignal>,
			user: UserData,
		): Promise<EncryptedContainer> => {
			const owner = session.current;
			const { mainKey, keyInfo } = await keystore.initPrf(credential, prfSalt, promptForPrfRetry);
			if (owner !== session.current) throw new Error("Wallet session ended");
			const result = await init(mainKey, keyInfo, user);
			return result;
		},
		[init]
	);

	const getPrfKeyInfo = useCallback(
		(id: BufferSource): WebauthnPrfEncryptionKeyInfo | undefined => {
			return privateData?.prfKeys.find(({ credentialId }) => toBase64Url(credentialId) === toBase64Url(id));
		},
		[privateData]
	);


	const getCachedUsers = useCallback((): CachedUser[] => {
		return [...(cachedUsers || [])];
	}, [cachedUsers]);

	const forgetCachedUser = useCallback((user: CachedUser): void => {
		setCachedUsers((cachedUsers) => cachedUsers.filter((cu) => cu.userHandleB64u !== user.userHandleB64u));
	}, [setCachedUsers]);

	const updateCachedUserDisplayName = useCallback((userHandleB64u: string, displayName: string): void => {
		setCachedUsers((cachedUsers) => cachedUsers.map((cu) =>
			cu.userHandleB64u === userHandleB64u
				? { ...cu, displayName }
				: cu
		));
	}, [setCachedUsers]);

	const updateCachedUserTenant = useCallback((userHandleB64u: string, tenant: { id: string; displayName?: string }): void => {
		setCachedUsers((cachedUsers) => cachedUsers.map((cu) =>
			cu.userHandleB64u === userHandleB64u
				? { ...cu, tenant }
				: cu
		));
	}, [setCachedUsers]);

	const getUserHandleB64u = useCallback(() => currentWallet()?.account ?? null, [currentWallet]);


	const addPrf = useCallback(
		async (
			credential: PublicKeyCredential,
			promptForPrfRetry: () => Promise<boolean | AbortSignal>,
		): Promise<[EncryptedContainer, CommitCallback]> => {
			const [privateData, mainKey] = await assertKeystoreOpen();
			const newPrivateData = await keystore.addPrf(privateData, credential, mainKey, promptForPrfRetry);
			return [
				newPrivateData,
				async () => {
					await writePrivateDataOnIdb(newPrivateData, userHandleB64u);
					setPrivateData(newPrivateData);
				},
			];
		},
		[setPrivateData, writePrivateDataOnIdb, userHandleB64u, assertKeystoreOpen]
	);

	const deletePrf = useCallback(
		(credentialId: Uint8Array): [EncryptedContainer, CommitCallback] => {
			const newPrivateData = keystore.deletePrf(privateData, credentialId);
			return [
				newPrivateData,
				async () => {
					await writePrivateDataOnIdb(newPrivateData, userHandleB64u);
					setPrivateData(newPrivateData);
				},
			];
		},
		[privateData, setPrivateData, writePrivateDataOnIdb, userHandleB64u]
	);

	const unlockPrf = useCallback(
		async (
			encryptedPrivateData: EncryptedContainer,
			credential: PublicKeyCredential,
			promptForPrfRetry: () => Promise<boolean | AbortSignal>,
			user: CachedUser | UserData | null,
		): Promise<[EncryptedContainer, CommitCallback] | null> => {
			const owner = session.current;
			const [unlockPrfResult,] = await keystore.unlockPrf(encryptedPrivateData, credential, promptForPrfRetry);
			if (owner !== session.current) throw new Error("Wallet session ended");
			const updatedPrivateData = await finishUnlock(unlockPrfResult, user, credential, promptForPrfRetry);
			return (
				updatedPrivateData
					?
					[updatedPrivateData,
						async () => {

						},
					]
					: null
			);
		},
		[finishUnlock]
	);

	const verifyPasskey = useCallback(async (signal: AbortSignal) => {
		const opened = isKeystoreOpen();
		if (!opened || !currentWallet()) throw new Error("Wallet locked");
		await keystore.verifyPasskey(opened[0], signal);
		const current = isKeystoreOpen();
		if (!current || !currentWallet() || current[0] !== opened[0] || current[1] !== opened[1]) {
			throw new Error("Wallet changed during authentication");
		}
	}, [isKeystoreOpen, currentWallet]);

	const getPrfKeyFromSession = useCallback(
		async (
			promptForPrfRetry: () => Promise<boolean | AbortSignal>,
		): Promise<[CryptoKey, WrappedKeyInfo]> => {
			if (privateData && privateData?.prfKeys?.length > 0) {
				const [prfKey, prfKeyInfo,] = await keystore.getPrfKey(privateData, null, promptForPrfRetry);
				return [prfKey, keystore.isPrfKeyV2(prfKeyInfo) ? prfKeyInfo : prfKeyInfo.mainKey];

			} else {
				throw new Error("Session not initialized");
			}
		},
		[privateData]
	);

	const upgradePrfKey = useCallback(
		async (
			prfKeyInfo: WebauthnPrfEncryptionKeyInfo,
			promptForPrfRetry: () => Promise<boolean | AbortSignal>,
		): Promise<[EncryptedContainer, CommitCallback]> => {
			if (keystore.isPrfKeyV2(prfKeyInfo)) {
				throw new Error("Key is already upgraded");

			} else if (privateData) {
				const newPrivateData = await keystore.upgradePrfKey(privateData, null, prfKeyInfo, promptForPrfRetry);
				return [
					newPrivateData,
					async () => {
						await writePrivateDataOnIdb(newPrivateData, userHandleB64u);
						setPrivateData(newPrivateData);
					},
				];

			} else {
				throw new Error("Session not initialized");
			}
		},
		[privateData, setPrivateData, writePrivateDataOnIdb, userHandleB64u]
	);

	/**
	 * @deprecated in favor of WscdManagerClient.signJwtPresentation().
	 *             Will be removed in a future release.
	 */
	const signJwtPresentation = useCallback(
		async (nonce: string, audience: string, verifiableCredentials: any[], transactionDataResponseParams?: { transaction_data_hashes: string[], transaction_data_hashes_alg: string[] }): Promise<{ vpjwt: string }> => (
			await keystore.signJwtPresentation(await openPrivateData(), nonce, audience, verifiableCredentials, transactionDataResponseParams)
		),
		[openPrivateData]
	);

	/**
	 * @deprecated in favor of WscdManagerClient.generateDeviceResponse().
	 *             Will be removed in a future release.
	 */
	const generateDeviceResponse = useCallback(
		async (mdocCredential: MDoc, presentationDefinition: any, nonce: string, clientId: string, responseUri: string, verifierJwkThumbprint: string | null): Promise<{ deviceResponseMDoc: MDoc }> => (
			await keystore.generateDeviceResponse(await openPrivateData(), mdocCredential, presentationDefinition, nonce, clientId, responseUri, verifierJwkThumbprint)
		),
		[openPrivateData]
	);

	/**
	 * @deprecated in favor of WscdManagerClient.generateDeviceResponseForDCAPI().
	 *             Will be removed in a future release.
	 */
	const generateDeviceResponseForDCAPI = useCallback(
		async (mdocCredential: MDoc, presentationDefinition: any, nonce: string, origin: string, verifierJwkThumbprint: string | null): Promise<{ deviceResponseMDoc: MDoc }> => (
			await keystore.generateDeviceResponseForDCAPI(await openPrivateData(), mdocCredential, presentationDefinition, nonce, origin, verifierJwkThumbprint)
		),
		[openPrivateData]
	);

	/**
	 * @deprecated in favor of WscdManagerClient.generateDeviceResponseWithProximity().
	 *             Will be removed in a future release.
	 */
	const generateDeviceResponseWithProximity = useCallback(
		async (mdocCredential: MDoc, presentationDefinition: any, sessionTranscriptBytes: any): Promise<{ deviceResponseMDoc: MDoc }> => (
			await keystore.generateDeviceResponseWithProximity(await openPrivateData(), mdocCredential, presentationDefinition, sessionTranscriptBytes)
		),
		[openPrivateData]
	);

	const isOpen = useCallback(() => !!currentWallet(), [currentWallet]);

	/**
	 * @deprecated in favor of WscdManagerClient.generateOpenid4vciProofs().
	 *             Will be removed in a future release.
	 */
	const generateOpenid4vciProofs = useCallback(async (requests: { nonce: string, audience: string, issuer: string }[]): Promise<[
		{ proof_jwts: string[] },
		AsymmetricEncryptedContainer,
		CommitCallback,
	]> => (
		await editPrivateData(async (originalContainer) => {
			const { nonce, audience, issuer } = requests[0]; // the first row is enough since the nonce remains the same
			return await keystore.generateOpenid4vciProofs(
				originalContainer,
				config.DID_KEY_VERSION,
				nonce,
				audience,
				issuer,
				requests.length
			);
		})
	), [editPrivateData]);

	/**
	 * @deprecated in favor of WscdManagerClient.generateKeypairs().
	 *             Will be removed in a future release.
	 */
	const generateKeypairs = useCallback(
		async (n: number): Promise<[
			{ keypairs: keystore.CredentialKeyPair[] },
			AsymmetricEncryptedContainer,
			CommitCallback,
		]> => (
			await editPrivateData(async (originalContainer) => {
				return await keystore.generateKeypairs(
					originalContainer,
					config.DID_KEY_VERSION,
					n
				);
			})
		),
		[editPrivateData]
	);


	const addCredentials = useCallback(async (credentials: { data: string, format: string, kid: string, batchId: number, credentialIssuerIdentifier: string, credentialConfigurationId: string, instanceId: number, credentialId?: number, }[]): Promise<[
		{},
		AsymmetricEncryptedContainer,
		CommitCallback,
	]> => {
		let [walletStateContainer, ,] = await openPrivateData();
		walletStateContainer = await foldOldEventsIntoBaseState(walletStateContainer);

		for (const { data, format, batchId, credentialIssuerIdentifier, kid, credentialConfigurationId, instanceId, credentialId } of credentials) {
			walletStateContainer = await addNewCredentialEvent(walletStateContainer, data, format, kid, batchId, credentialIssuerIdentifier, credentialConfigurationId, instanceId, credentialId);
		}

		return editPrivateData(async (originalContainer) => {
			const { newContainer } = await keystore.updateWalletState(originalContainer, walletStateContainer);
			return [{}, newContainer];
		})
	}, [editPrivateData, openPrivateData])


	const getAllCredentials = useCallback(async (): Promise<WalletStateCredential[] | null> => {
		return currentWallet()?.state.credentials ?? null;
	}, [currentWallet]);


	const deleteCredentialsByBatchId = useCallback(async (batchId: number): Promise<[
		{},
		AsymmetricEncryptedContainer,
		CommitCallback,
	]> => {
		let [walletStateContainer, ,] = await openPrivateData();
		walletStateContainer = await foldOldEventsIntoBaseState(walletStateContainer);

		const calculatedWalletState = getCalculatedWalletState();
		if (!calculatedWalletState) throw new Error("Wallet session ended");
		const credentialsToBeDeleted = calculatedWalletState.credentials.filter((cred) => cred.batchId === batchId);
		const deletedCredentialIds = new Set(credentialsToBeDeleted.map((cred) => cred.credentialId));
		for (const cred of credentialsToBeDeleted) {
			walletStateContainer = await addDeleteCredentialEvent(walletStateContainer, cred.credentialId);
			// delete keypair
			const kid = calculatedWalletState.credentials.filter((c) => c.credentialId === cred.credentialId).map((c) => c.kid)[0];
			if (kid) {
				walletStateContainer = await addDeleteKeypairEvent(walletStateContainer, kid);
			}
		}

		// delete presentations that reference any of the deleted credentials
		// (unless the deployment has opted to preserve history via config)
		if (!config.PRESERVE_PRESENTATION_HISTORY) {
			const presentationsToDelete = calculatedWalletState.presentations.filter((p) =>
				p.usedCredentialIds.some((id) => deletedCredentialIds.has(id))
			);
			for (const presentation of presentationsToDelete) {
				walletStateContainer = await addDeletePresentationEvent(walletStateContainer, presentation.presentationId);
			}
		}

		return editPrivateData(async (originalContainer) => {
			const { newContainer } = await keystore.updateWalletState(originalContainer, walletStateContainer);
			return [{}, newContainer];
		});

	}, [editPrivateData, openPrivateData, getCalculatedWalletState]);


	const addPresentations = useCallback(async (presentations: { transactionId: number, data: string, usedCredentialIds: number[], audience: string, }[]): Promise<[
		{},
		AsymmetricEncryptedContainer,
		CommitCallback,
	]> => {
		let [walletStateContainer, ,] = await openPrivateData();
		walletStateContainer = await foldOldEventsIntoBaseState(walletStateContainer);

		for (const { transactionId, data, usedCredentialIds, audience } of presentations) {
			walletStateContainer = await addNewPresentationEvent(walletStateContainer,
				transactionId,
				data,
				usedCredentialIds,
				Math.floor(new Date().getTime() / 1000),
				audience
			);
		}

		return editPrivateData(async (originalContainer) => {
			const { newContainer } = await keystore.updateWalletState(originalContainer, walletStateContainer);
			return [{}, newContainer];
		})
	}, [editPrivateData, openPrivateData])
	const getAllPresentations = useCallback(async (): Promise<WalletStatePresentation[] | null> => {
		return currentWallet()?.state.presentations ?? null;
	}, [currentWallet]);


	const saveCredentialIssuanceSessions = useCallback(async (newIssuanceSessions: WalletStateCredentialIssuanceSession[], deletedSessions: number[] = []): Promise<[
		{},
		AsymmetricEncryptedContainer,
		CommitCallback,
	]> => {
		let [walletStateContainer, ,] = await openPrivateData();
		walletStateContainer = await foldOldEventsIntoBaseState(walletStateContainer);

		for (const issuanceSession of newIssuanceSessions) {
			walletStateContainer = await addSaveCredentialIssuanceSessionEvent(walletStateContainer,
				issuanceSession.sessionId,
				issuanceSession.credentialIssuerIdentifier,
				issuanceSession.state,
				issuanceSession.code_verifier,
				issuanceSession.credentialConfigurationId,
				issuanceSession.tokenResponse,
				issuanceSession.dpop,
				issuanceSession.firstPartyAuthorization,
				issuanceSession.credentialEndpoint,
				issuanceSession.created,
			);
		}
		for (const sessionId of deletedSessions) {
			walletStateContainer = await addDeleteCredentialIssuanceSessionEvent(walletStateContainer, sessionId);
		}

		return editPrivateData(async (originalContainer) => {
			const { newContainer } = await keystore.updateWalletState(originalContainer, walletStateContainer);
			return [{}, newContainer];
		});
	}, [editPrivateData, openPrivateData]);

	const getCredentialIssuanceSessionByState = useCallback(async (state: string): Promise<WalletStateCredentialIssuanceSession | null> => {
		return currentWallet()?.state.credentialIssuanceSessions.find(s => s.state === state) ?? null;
	}, [currentWallet]);

	const alterSettings = useCallback(async (settings: WalletStateSettings): Promise<[
		{},
		AsymmetricEncryptedContainer,
		CommitCallback,
	]> => {
		let [walletStateContainer, ,] = await openPrivateData();
		walletStateContainer = await foldOldEventsIntoBaseState(walletStateContainer);
		walletStateContainer = await addAlterSettingsEvent(walletStateContainer, settings);

		return editPrivateData(async (originalContainer) => {
			const { newContainer } = await keystore.updateWalletState(originalContainer, walletStateContainer);
			return [{}, newContainer];
		});
	}, [editPrivateData, openPrivateData]);

	const syncWithRemoteData = useCallback(async (remotePrivateDataRaw: Uint8Array): Promise<Result<keystore.AsymmetricEncryptedContainer, 'keystoreNotOpen' | 'mergeFailed' | 'unsupportedVersion'> > => {
		if (!privateData || !mainKey) {
			return err('keystoreNotOpen');
		}

		try {
			const owner = getWalletSession();
			if (owner === null) return err('keystoreNotOpen');
			const remotePrivateData = await keystore.parsePrivateData(remotePrivateDataRaw);
			const [localPrivateData, localMainKey] = await assertKeystoreOpen();
			const [remoteContainer, remoteMainKey,] = await keystore.openPrivateData(localMainKey, remotePrivateData);
			const [localContainer, ,] = await keystore.openPrivateData(localMainKey, localPrivateData);
			const mergedContainer = await mergeEventHistories(remoteContainer, localContainer);

			const { newContainer } = await keystore.updateWalletState([
				keystore.assertAsymmetricEncryptedContainer(remotePrivateData),
				remoteMainKey,
			], mergedContainer as CurrentSchema.WalletStateContainer);
			const [newPrivateDataEncryptedContainer, newMainKey] = newContainer;

			const foldedState = foldState(mergedContainer as CurrentSchema.WalletStateContainer);
			await commitWallet(owner, userHandleB64u, newPrivateDataEncryptedContainer, newMainKey, foldedState);
			return ok(newPrivateDataEncryptedContainer);
		} catch (error) {
			if (error instanceof UnsupportedSchemaVersionError) {
				console.error("Remote data has a schema version this wallet does not support", error);
				return err('unsupportedVersion');
			}
			logger.error("Failed to sync with remote data");
			return err('mergeFailed');
		}
	}, [privateData, mainKey, assertKeystoreOpen, userHandleB64u, commitWallet, getWalletSession]);

	const exportToWscdContainer = useCallback(async (): Promise<WscdContainer> => {
		const wallet = getCalculatedWalletState();
		if (!wallet) throw new Error("Wallet session ended");
		const keypairs = wallet.keypairs;

		const keys = keypairs
			.filter((k) => k?.keypair?.privateKey?.d)
			.map(({ kid, keypair }) => ({
				kid,
				algorithm: keypair.alg,
				d: keypair.privateKey.d,
				created_at: 0, // keystore doesn't carry this info
			}));

		return {
			keys,
			lifecycle: {},
		}
	}, [getCalculatedWalletState]);

	const importFromWscdContainer = useCallback<LocalStorageKeystore['importFromWscdContainer']>(
		async (container: ExportedWscdContainer) => {
			let [walletStateContainer, ,] = await openPrivateData();
			walletStateContainer = await foldOldEventsIntoBaseState(walletStateContainer);

			const existing = new Set(foldState(walletStateContainer).keypairs.map((k) => k.kid));
			const toAdd = container.keys.filter((k) => !existing.has(k.kid));
			if (toAdd.length === 0) {
				const [privateData] = await assertKeystoreOpen();
				return [{}, keystore.assertAsymmetricEncryptedContainer(privateData), async () => {}];
			}

			for (const { kid, algorithm, d, publicKey } of toAdd) {
				const keypair: keystore.CredentialKeyPair = {
					kid,
					did: await keystore.createDidFromJwk(publicKey, config.DID_KEY_VERSION),
					alg: algorithm,
					publicKey,
					privateKey: { ...publicKey, d }, // full JWK, not d-only
				};
				walletStateContainer = await addNewKeypairEvent(walletStateContainer, kid, keypair);
			}

			return await editPrivateData(async (originalContainer) => {
				const { newContainer } = await keystore.updateWalletState(originalContainer, walletStateContainer);
				return [{}, newContainer];
			});
		},
		[editPrivateData, openPrivateData, assertKeystoreOpen],
	);


	return useMemo(() => ({
		isOpen,
		close,
		initPrf,
		addPrf,
		deletePrf,
		unlockPrf,
		getPrfKeyInfo,
		getPrfKeyFromSession,
		verifyPasskey,
		upgradePrfKey,
		getCachedUsers,
		forgetCachedUser,
		updateCachedUserDisplayName,
		updateCachedUserTenant,
		getUserHandleB64u,
		signJwtPresentation,
		generateOpenid4vciProofs,
		generateKeypairs,
		generateDeviceResponse,
		generateDeviceResponseForDCAPI,
		generateDeviceResponseWithProximity,
		getCalculatedWalletState,
		getWalletSession,
		getAllCredentials,
		addCredentials,
		deleteCredentialsByBatchId,
		addPresentations,
		getAllPresentations,
		saveCredentialIssuanceSessions,
		getCredentialIssuanceSessionByState,
		alterSettings,
		syncWithRemoteData,
		exportToWscdContainer,
		importFromWscdContainer,
	}), [
		isOpen,
		close,
		initPrf,
		addPrf,
		deletePrf,
		unlockPrf,
		getPrfKeyInfo,
		getPrfKeyFromSession,
		verifyPasskey,
		upgradePrfKey,
		getCachedUsers,
		forgetCachedUser,
		updateCachedUserDisplayName,
		updateCachedUserTenant,
		getUserHandleB64u,
		signJwtPresentation,
		generateOpenid4vciProofs,
		generateKeypairs,
		generateDeviceResponse,
		generateDeviceResponseForDCAPI,
		generateDeviceResponseWithProximity,
		getCalculatedWalletState,
		getWalletSession,
		getAllCredentials,
		addCredentials,
		deleteCredentialsByBatchId,
		addPresentations,
		getAllPresentations,
		saveCredentialIssuanceSessions,
		getCredentialIssuanceSessionByState,
		alterSettings,
		syncWithRemoteData,
		exportToWscdContainer,
		importFromWscdContainer,
	]);
}
