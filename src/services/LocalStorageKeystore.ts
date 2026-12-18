import { useCallback, useEffect, useState, useMemo, useRef } from "react";
import { useNavigate } from 'react-router';
import { ok, err, type Result } from '@sirosfoundation/result';
import * as config from "../config";
import { useClearStorages, useLocalStorage, useSessionStorage } from "../hooks/useStorage";
import { fromBase64Url, toBase64Url } from '@/lib/utils';
import { useIndexedDb } from "../hooks/useIndexedDb";
import { useOnUserInactivity } from "../hooks/useOnUserInactivity";
import { logger } from "../logger";

import * as keystore from "./keystore";
import type { EncryptedContainer, PrivateData, UnlockSuccess, WebauthnPrfSaltInfo } from "./keystore";
import { WalletStateUtils } from "./WalletStateUtils";
import { addAlterSettingsEvent, addDeleteCredentialEvent, addDeleteCredentialIssuanceSessionEvent, addDeleteKeypairEvent, addDeletePresentationEvent, addNewCredentialEvent, addNewKeypairEvent, addNewPresentationEvent, addSaveCredentialIssuanceSessionEvent, CurrentSchema, foldOldEventsIntoBaseState, foldState, mergeEventHistories } from "./WalletStateSchema";
import { UserId } from "@/api/types";
import { addItem, getItem, removeItem } from "@/indexedDB";
import { UnsupportedSchemaVersionError, WalletStateContainerGeneric } from "./WalletStateSchemaCommon";
import { ExportedWscdContainer, WscdContainer } from "@/lib/wscd-manager";
import { useErrorBoundary } from "react-error-boundary";
import { buildTenantRoutePath, getTenantFromUrlPath } from "@/lib/tenant";
import type { OnPrfOutput } from "./keystore";
import type { UnverifiedPasskey } from "@/lib/private-data";
import { getKnownUser } from "@/lib/known-users";
import { isCannotDecrypt, pendingUploadKey, WorkerError } from "@/lib/private-data";
import { notify } from "@/context/notifier";

type WalletState = CurrentSchema.WalletState;
type WalletStateCredential = CurrentSchema.WalletStateCredential;
type WalletStateCredentialIssuanceSession = CurrentSchema.WalletStateCredentialIssuanceSession;
type WalletStatePresentation = CurrentSchema.WalletStatePresentation;
type WalletStateSettings = CurrentSchema.WalletStateSettings;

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
/**
 * Marks this tab as unlocked; the keys themselves live in the private data
 * worker.
 *
 * @todo remove, it is technically redundant
 */
export const SESSION_UNLOCKED_KEY = 'privateDataUnlocked';
/**
 * @deprecated Replaced by ActiveTabLock.
 */
export const SESSION_TAB_ID_KEY = 'tabId';

export interface LocalStorageKeystore {
	isOpen(): boolean,
	close(): Promise<void>,

	initPrf(
		credential: PublicKeyCredential,
		prfSalt: Uint8Array,
		promptForPrfRetry: () => Promise<boolean | AbortSignal>,
		user: UserData,
		onPrfOutput?: OnPrfOutput,
	): Promise<EncryptedContainer>,
	addPrf(
		credential: PublicKeyCredential,
		promptForPrfRetry: () => Promise<boolean | AbortSignal>,
	): Promise<[EncryptedContainer, CommitCallback]>,
	deletePrf(credentialId: Uint8Array): [EncryptedContainer, CommitCallback],
	unlockPrf(
		privateData: EncryptedContainer,
		passkeys: UnverifiedPasskey[],
		credential: PublicKeyCredential,
		promptForPrfRetry: () => Promise<boolean | AbortSignal>,
		user: CachedUser | UserData,
		onPrfOutput?: OnPrfOutput,
	): Promise<[EncryptedContainer, CommitCallback] | null>,
	getPrfKeyFromSession(
		promptForPrfRetry: () => Promise<boolean | AbortSignal>,
	): Promise<void>,
	/**
	 * Call this after the session starts, so a reload can read the copy on
	 * this device.
	 */
	storeSessionCopy(userHandleB64u: string): Promise<void>,
	readLocalCopy(userHandleB64u: string): Promise<EncryptedContainer | null>,
	getCachedUsers(): CachedUser[],
	forgetCachedUser(user: CachedUser): void,
	updateCachedUserDisplayName(userHandleB64u: string, displayName: string): void,
	updateCachedUserTenant(userHandleB64u: string, tenant: { id: string; displayName?: string }): void,
	getUserHandleB64u(): string | null,
	getCalculatedWalletState(): WalletState | null,
	addCredentials(credentials: { data: string, format: string, kid: string, batchId: number, credentialIssuerIdentifier: string, credentialConfigurationId: string, instanceId: number, credentialId?: number }[]): Promise<[
		{},
		EncryptedContainer,
		CommitCallback,
	]>,
	deleteCredentialsByBatchId(batchId: number): Promise<[
		{},
		EncryptedContainer,
		CommitCallback,
	]>,
	getAllCredentials(): Promise<WalletStateCredential[] | null>,
	addPresentations(presentations: { transactionId: number, data: string, usedCredentialIds: number[], audience: string, }[]): Promise<[
		{},
		EncryptedContainer,
		CommitCallback,
	]>,
	getAllPresentations(): Promise<WalletStatePresentation[] | null>,
	saveCredentialIssuanceSessions(newIssuanceSessions: WalletStateCredentialIssuanceSession[], deletedSessions: number[]): Promise<[
		{},
		EncryptedContainer,
		CommitCallback,
	]>,
	getCredentialIssuanceSessionByState(state: string): Promise<WalletStateCredentialIssuanceSession | null>,
	alterSettings(settings: WalletStateSettings): Promise<[
		{},
		EncryptedContainer,
		CommitCallback,
	]>,
	/**
	 * Sync with remote private data without requiring re-authentication.
	 * Decrypts the remote data with this session and merges it with local data.
	 * @param remotePrivateDataRaw - Raw private data bytes from the server
	 */
	syncWithRemoteData(remotePrivateDataRaw: Uint8Array): Promise<Result<EncryptedContainer, 'keystoreNotOpen' | 'mergeFailed' | 'unsupportedVersion'>>,
	/**
	 * Softkey only: raw private keys leave the keystore because there is no secure element yet.
	 * Isolated plugins (fido2/r2ps/native) must never export `d`.
	 */
	exportToWscdContainer(): Promise<WscdContainer>,
	importFromWscdContainer(container: ExportedWscdContainer): Promise<[
		{},
		EncryptedContainer,
		CommitCallback,
	]>
}

/** A stateful wrapper around the keystore module, storing state in the browser's localStorage and sessionStorage. */
export function useLocalStorageKeystore(
	eventTarget: EventTarget,
	onEncrypt: keystore.OnEncrypt,
	onDecrypt: keystore.OnDecrypt,
	onEncryptForSession: keystore.OnEncryptForSession,
): LocalStorageKeystore {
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

	const [unlocked, setUnlockedStorage, clearUnlocked] = useSessionStorage<boolean>(SESSION_UNLOCKED_KEY, false);
	const unlockedRef = useRef<boolean>(false);
	const [calculatedWalletState, setCalculatedWalletState] = useState<WalletState | null>(null);
	const clearSessionStorage = useClearStorages(clearUserHandleB64u, clearUnlocked, clearTabId);

	const navigate = useNavigate();

	useEffect(() => {
		privateDataRef.current = privateData;
	}, [privateData]);

	useEffect(() => {
		unlockedRef.current = unlocked;
	}, [unlocked]);

	const setPrivateData = useCallback((newPrivateData: EncryptedContainer | null) => {
		privateDataRef.current = newPrivateData;
		setPrivateDataState(newPrivateData);
	}, []);

	const setUnlocked = useCallback((value: boolean) => {
		unlockedRef.current = value;
		setUnlockedStorage(value);
	}, [setUnlockedStorage]);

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
			(async () => {
				const val = await readPrivateDataFromIdb(userHandleB64u);
				if (val) {
					setPrivateData(val);
				}
			})();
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

	/**
	 * Kept in the `users` store, which survives logout (unlike this hook's own
	 * database), so the passkey can open it for an offline login. Only
	 * forgetting the account removes it.
	 */
	const writeOfflineCopy = useCallback(async (container: EncryptedContainer, userHandleB64u: string) => {
		const userId = UserId.fromUserHandle(fromBase64Url(userHandleB64u)).id;
		const record = await getItem("users", userId);
		await addItem("users", userId, { ...record, privateData: keystore.serializePrivateData(container) });
	}, []);

	const readLocalCopy = useCallback(async (userHandleB64u: string): Promise<EncryptedContainer | null> => {
		const userId = UserId.fromUserHandle(fromBase64Url(userHandleB64u)).id;
		const record = await getItem("users", userId);
		return record?.privateData ? await keystore.parsePrivateData(record.privateData) : null;
	}, []);

	/**
	 * Keeps the copy on this device encrypted for this session, so a reload
	 * can read it with the session keys. `container` is the uploaded one.
	 */
	const storeLocally = useCallback(async (
		container: EncryptedContainer,
		content: PrivateData,
		userHandleB64u: string,
	) => {
		let local = container;
		try {
			local = await keystore.toSessionCopy(container, content, onEncryptForSession);
		} catch (err) {
			// At signup the session starts after the first write; storeSessionCopy
			// replaces this copy then.
			if (!(err instanceof WorkerError && err.code === 'no_session')) throw err;
		}
		await writePrivateDataOnIdb(local, userHandleB64u);
		await writeOfflineCopy(local, userHandleB64u);
		setPrivateData(local);
	}, [onEncryptForSession, writePrivateDataOnIdb, writeOfflineCopy, setPrivateData]);

	const closeSessionTabLocal = useCallback(
		async (): Promise<void> => {
			eventTarget.dispatchEvent(new CustomEvent(KeystoreEvent.CloseSessionTabLocal));
			clearSessionStorage();
		},
		[clearSessionStorage, eventTarget],
	);

	const close = useCallback(
		async (): Promise<void> => {
			logger.debug('Keystore Close');
			await clearPrivateData(userHandleB64u);
			await idb.destroy();
			setCalculatedWalletState(null);
			clearGlobalUserHandleB64u();
			clearGlobalTabId();
		},
		[idb, clearGlobalUserHandleB64u, clearGlobalTabId, clearPrivateData, setCalculatedWalletState, userHandleB64u],
	);

	const isKeystoreOpen = useCallback((): false | EncryptedContainer => {
		const pd = privateDataRef.current === undefined ? privateData : privateDataRef.current;
		const isUnlocked = unlockedRef.current === undefined ? unlocked : unlockedRef.current;
		if (pd && isUnlocked) {
			return pd;
		}

		return false;
	}, [privateData, unlocked]);

	const assertKeystoreOpen = useCallback(async (): Promise<EncryptedContainer> => {
		const openedKeystore = isKeystoreOpen();
		if (openedKeystore) {
			return openedKeystore;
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
		const checkPrivateData = async () => {
			// Only run cleanup when this tab actually has a local session. While a
			// login is in progress the server session cookie already exists but
			// globalUserHandleB64u is not set yet. bailing out here prevents this
			// effect from logging the user out immediately after login.
			if (!userHandleB64u) {
				return;
			}

			if (!globalUserHandleB64u) {
				closeSessionTabLocal();
				return;
			}

			const privateData = await readPrivateDataFromIdb(globalUserHandleB64u);
			if (!privateData) {
				closeSessionTabLocal();
			}
		};

		checkPrivateData();
	}, [closeSessionTabLocal, userHandleB64u, globalUserHandleB64u, readPrivateDataFromIdb]);

	const openPrivateData = useCallback(async (): Promise<[PrivateData, WalletState]> => {
		const privateData = await assertKeystoreOpen();
		try {
			return await keystore.openPrivateData(privateData, onDecrypt);
		} catch (err) {
			// This session isn't a recipient of the stored data: re-authenticating fixes that.
			if (isCannotDecrypt(err)) {
				logger.debug("Navigating to login-state to handle decryption failure");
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
	}, [assertKeystoreOpen, navigate, userHandleB64u, showBoundary, onDecrypt]);

	const editPrivateData = useCallback(async <T>(
		action: (container: EncryptedContainer) => Promise<[T, EncryptedContainer]>,
	): Promise<[T, EncryptedContainer, CommitCallback]> => {
		const privateData = await assertKeystoreOpen();
		const [result, newPrivateData] = await action(privateData);
		// after private data update, the calculated wallet state must be re-computed
		const [newContent, newCalculatedWalletState] = await keystore.openPrivateData(newPrivateData, onDecrypt);
		return [
			result,
			newPrivateData,
			async () => {
				await storeLocally(newPrivateData, newContent, userHandleB64u);
				setCalculatedWalletState(newCalculatedWalletState);
			},
		];
	}, [assertKeystoreOpen, userHandleB64u, storeLocally, onDecrypt]);

	const finishUnlock = useCallback(async (
		unlockSuccess: UnlockSuccess,
		user: CachedUser | UserData | null,
		credential: PublicKeyCredential | null,
		promptForPrfRetry: () => Promise<boolean | AbortSignal>,
		passkeys: UnverifiedPasskey[] = [],
	): Promise<keystore.EncryptedContainer> => {
		if (user) {
			const userHandleB64u = ("prfKeys" in user
				? user.userHandleB64u
				: toBase64Url(user.userHandle)
			);
			let newEncryptedContainer: keystore.EncryptedContainer;

			if (isKeystoreOpen()) { // keystore is already opened
				const localPrivateData = await assertKeystoreOpen();
				const [remoteContainer] = await keystore.openPrivateData(
					unlockSuccess.privateData,
					onDecrypt,
				);

				const [localContainer] = await keystore.openPrivateData(
					localPrivateData,
					onDecrypt,
				);

				const mergedContainer = await mergeEventHistories(remoteContainer, localContainer);

				const { newContainer } = await keystore.updateWalletState(
					unlockSuccess.privateData,
					mergedContainer as CurrentSchema.WalletStateContainer,
					onEncrypt,
					onDecrypt
				);

				await storeLocally(newContainer, mergedContainer as CurrentSchema.WalletStateContainer, userHandleB64u);
				newEncryptedContainer = newContainer;
				setUnlocked(true);
				const foldedState = foldState(mergedContainer as CurrentSchema.WalletStateContainer);
				setCalculatedWalletState(foldedState);
			}
			else {
				async function mergeWithLocalEncryptedPrivateData(container: [EncryptedContainer, WalletStateContainerGeneric]): Promise<[EncryptedContainer, WalletStateContainerGeneric]> {
					// Not this hook's own store: logout destroys that, and changes
					// made offline before a logout still have to be merged.
					const userId = UserId.fromUserHandle(fromBase64Url(userHandleB64u)).id;
					const record = await getItem("users", userId);
					const candidates: Uint8Array[] = [...(record?.unsyncedPrivateData ?? [])];
					if (record?.privateData && localStorage.getItem(pendingUploadKey(userHandleB64u)) !== null) {
						candidates.push(record.privateData);
					}
					if (candidates.length === 0) {
						return container;
					}

					// A copy is only locked for the passkeys trusted when it was
					// written, so it's kept until one of those logs in.
					let merged: WalletStateContainerGeneric = unlockedContainer;
					const stillLocked: Uint8Array[] = [];
					for (const candidate of candidates) {
						try {
							const [content] = await keystore.openPrivateData(await keystore.parsePrivateData(candidate), onDecrypt);
							merged = await mergeEventHistories(merged, content);
						} catch (err) {
							if (!isCannotDecrypt(err)) throw err;
							stillLocked.push(candidate);
						}
					}
					await addItem("users", userId, { ...record, unsyncedPrivateData: stillLocked });
					if (stillLocked.length > 0) {
						notify('offlineChangesWaiting');
					}

					if (merged === unlockedContainer) {
						return container;
					}
					const { newContainer } = await keystore.updateWalletState(
						unlockSuccess.privateData,
						merged as CurrentSchema.WalletStateContainer,
						onEncrypt,
						onDecrypt,
					);
					return [newContainer, merged];
				}
				const { privateData } = unlockSuccess;
				const [unlockedContainer] = await keystore.openPrivateData(privateData, onDecrypt);
				const [encryptedContainer, decryptedWalletState] = await mergeWithLocalEncryptedPrivateData([privateData, unlockedContainer]);
				const foldedState = foldState(decryptedWalletState as CurrentSchema.WalletStateContainer);
				newEncryptedContainer = encryptedContainer;
				setUnlocked(true);
				await storeLocally(encryptedContainer, decryptedWalletState as PrivateData, userHandleB64u);
				// after private data update, the calculated wallet state must be re-computed
				setCalculatedWalletState(foldedState);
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
		setUnlocked,
		setCalculatedWalletState,
		setTabId,
		setGlobalTabId,
		tabId,
		storeLocally,
		assertKeystoreOpen,
		isKeystoreOpen,
		onEncrypt,
		onDecrypt,
	]);


	useEffect(() => {
		// initialize calculated wallet state
		if (unlocked && privateData && calculatedWalletState === null) {
			(async () => {
				try {
					const pd = await assertKeystoreOpen();
					const [, newCalculatedWalletState] = await keystore.openPrivateData(pd, onDecrypt);
					setCalculatedWalletState(newCalculatedWalletState);
				} catch (err) {
					logger.error("Failed to initialize wallet state after unlock", err);
					if (!isCannotDecrypt(err)) {
						showBoundary(err);
						return;
					}

					// This session isn't a recipient of the stored data, so it has to log in again.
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
	}, [unlocked, privateData, calculatedWalletState, assertKeystoreOpen, showBoundary, userHandleB64u, closeSessionTabLocal, navigate, onDecrypt]);

	const init = useCallback(async (
		prfKeys: WebauthnPrfSaltInfo[],
		user: UserData,
	): Promise<EncryptedContainer> => {
		const unlockSuccess = await keystore.init(prfKeys, onEncrypt, onDecrypt);
		const privateData = await finishUnlock(unlockSuccess, user, null, async () => false);
		return privateData;
	},
		[finishUnlock, onEncrypt, onDecrypt]
	);

	const initPrf = useCallback(
		async (
			credential: PublicKeyCredential,
			prfSalt: Uint8Array,
			promptForPrfRetry: () => Promise<boolean | AbortSignal>,
			user: UserData,
			onPrfOutput?: OnPrfOutput,
		): Promise<EncryptedContainer> => {
			const prfKeys = await keystore.initPrf(credential, prfSalt, promptForPrfRetry, onPrfOutput);
			return await init(prfKeys, user);
		},
		[init]
	);


	const getCachedUsers = useCallback((): CachedUser[] => {
		return [...(cachedUsers || [])];
	}, [cachedUsers]);

	const forgetCachedUser = useCallback((user: CachedUser): void => {
		setCachedUsers((cachedUsers) => cachedUsers.filter((cu) => cu.userHandleB64u !== user.userHandleB64u));
		void removeItem("users", UserId.fromUserHandle(fromBase64Url(user.userHandleB64u)).id);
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

	const getUserHandleB64u = useCallback((): string | null => {
		return (userHandleB64u);
	}, [userHandleB64u]);


	const addPrf = useCallback(
		async (
			credential: PublicKeyCredential,
			promptForPrfRetry: () => Promise<boolean | AbortSignal>,
		): Promise<[EncryptedContainer, CommitCallback]> => {
			const privateData = await assertKeystoreOpen();
			const newPrivateData = await keystore.addPrf(privateData, credential, promptForPrfRetry);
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
			passkeys: UnverifiedPasskey[],
			credential: PublicKeyCredential,
			promptForPrfRetry: () => Promise<boolean | AbortSignal>,
			user: CachedUser | UserData | null,
			onPrfOutput?: OnPrfOutput,
		): Promise<[EncryptedContainer, CommitCallback] | null> => {
			const [unlockPrfResult,] = await keystore.unlockPrf(encryptedPrivateData, passkeys, credential, promptForPrfRetry, onPrfOutput, onDecrypt);
			const updatedPrivateData = await finishUnlock(unlockPrfResult, user, credential, promptForPrfRetry, passkeys);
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
		[finishUnlock, onDecrypt]
	);

	const getPrfKeyFromSession = useCallback(
		async (
			promptForPrfRetry: () => Promise<boolean | AbortSignal>,
		): Promise<void> => {
			const userId = UserId.fromUserHandle(fromBase64Url(userHandleB64u)).id;
			const passkeys = getKnownUser(window.localStorage, userId)?.passkeys ?? [];
			if (passkeys.length === 0) {
				throw new Error("Session not initialized");
			}
			await keystore.getPrfKey(passkeys, null, promptForPrfRetry);
		},
		[userHandleB64u]
	);

	const isOpen = useCallback((): boolean => {
		return privateData !== null && unlocked;
	}, [privateData, unlocked]);

	const getCalculatedWalletState = useCallback((): WalletState | null => {
		return (calculatedWalletState);
	}, [calculatedWalletState]);

	const addCredentials = useCallback(async (credentials: { data: string, format: string, kid: string, batchId: number, credentialIssuerIdentifier: string, credentialConfigurationId: string, instanceId: number, credentialId?: number, }[]): Promise<[
		{},
		EncryptedContainer,
		CommitCallback,
	]> => {
		let [walletStateContainer, ,] = await openPrivateData();
		walletStateContainer = await foldOldEventsIntoBaseState(walletStateContainer);

		for (const { data, format, batchId, credentialIssuerIdentifier, kid, credentialConfigurationId, instanceId, credentialId } of credentials) {
			walletStateContainer = await addNewCredentialEvent(walletStateContainer, data, format, kid, batchId, credentialIssuerIdentifier, credentialConfigurationId, instanceId, credentialId);
		}

		return editPrivateData(async (originalContainer) => {
			const { newContainer } = await keystore.updateWalletState(
				originalContainer,
				walletStateContainer,
				onEncrypt,
				onDecrypt,
			);
			return [{}, newContainer];
		})
	}, [editPrivateData, openPrivateData, onEncrypt, onDecrypt])


	const getAllCredentials = useCallback(async (): Promise<WalletStateCredential[] | null> => {
		return calculatedWalletState ? calculatedWalletState.credentials : null;
	}, [calculatedWalletState]);


	const deleteCredentialsByBatchId = useCallback(async (batchId: number): Promise<[
		{},
		EncryptedContainer,
		CommitCallback,
	]> => {
		let [walletStateContainer, ,] = await openPrivateData();
		walletStateContainer = await foldOldEventsIntoBaseState(walletStateContainer);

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
			const { newContainer } = await keystore.updateWalletState(
				originalContainer,
				walletStateContainer,
				onEncrypt,
				onDecrypt,
			);
			return [{}, newContainer];
		});

	}, [editPrivateData, openPrivateData, onEncrypt, onDecrypt, calculatedWalletState]);


	const addPresentations = useCallback(async (presentations: { transactionId: number, data: string, usedCredentialIds: number[], audience: string, }[]): Promise<[
		{},
		EncryptedContainer,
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
			const { newContainer } = await keystore.updateWalletState(
				originalContainer,
				walletStateContainer,
				onEncrypt,
				onDecrypt,
			);
			return [{}, newContainer];
		})
	}, [editPrivateData, openPrivateData, onEncrypt, onDecrypt]);

	const getAllPresentations = useCallback(async (): Promise<WalletStatePresentation[] | null> => {
		return calculatedWalletState ? calculatedWalletState.presentations : null;
	}, [calculatedWalletState]);


	const saveCredentialIssuanceSessions = useCallback(async (newIssuanceSessions: WalletStateCredentialIssuanceSession[], deletedSessions: number[] = []): Promise<[
		{},
		EncryptedContainer,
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
			const { newContainer } = await keystore.updateWalletState(
				originalContainer,
				walletStateContainer,
				onEncrypt,
				onDecrypt,
			);
			return [{}, newContainer];
		});
	}, [editPrivateData, openPrivateData, onEncrypt, onDecrypt]);

	const getCredentialIssuanceSessionByState = useCallback(async (state: string): Promise<WalletStateCredentialIssuanceSession | null> => {
		return calculatedWalletState ? calculatedWalletState.credentialIssuanceSessions.filter((s: WalletStateCredentialIssuanceSession) => s.state === state)[0] : null;
	}, [calculatedWalletState]);

	const alterSettings = useCallback(async (settings: WalletStateSettings): Promise<[
		{},
		EncryptedContainer,
		CommitCallback,
	]> => {
		let [walletStateContainer, ,] = await openPrivateData();
		walletStateContainer = await foldOldEventsIntoBaseState(walletStateContainer);
		walletStateContainer = await addAlterSettingsEvent(walletStateContainer, settings);

		return editPrivateData(async (originalContainer) => {
			const { newContainer } = await keystore.updateWalletState(
				originalContainer,
				walletStateContainer,
				onEncrypt,
				onDecrypt,
			);
			return [{}, newContainer];
		});
	}, [editPrivateData, openPrivateData, onEncrypt, onDecrypt]);

	const syncWithRemoteData = useCallback(async (remotePrivateDataRaw: Uint8Array): Promise<Result<EncryptedContainer, 'keystoreNotOpen' | 'mergeFailed' | 'unsupportedVersion'> > => {
		if (!privateData || !unlocked) {
			return err('keystoreNotOpen');
		}

		try {
			const remotePrivateData = await keystore.parsePrivateData(remotePrivateDataRaw);
			const localPrivateData = await assertKeystoreOpen();
			const [remoteContainer] = await keystore.openPrivateData(remotePrivateData, onDecrypt);
			const [localContainer] = await keystore.openPrivateData(localPrivateData, onDecrypt);
			const mergedContainer = await mergeEventHistories(remoteContainer, localContainer);

			const { newContainer } = await keystore.updateWalletState(
				remotePrivateData,
				mergedContainer as CurrentSchema.WalletStateContainer,
				onEncrypt,
				onDecrypt
			);

			await storeLocally(newContainer, mergedContainer as CurrentSchema.WalletStateContainer, userHandleB64u);

			const foldedState = foldState(mergedContainer as CurrentSchema.WalletStateContainer);
			setCalculatedWalletState(foldedState);

			return ok(newContainer);
		} catch (error) {
			if (error instanceof UnsupportedSchemaVersionError) {
				console.error("Remote data has a schema version this wallet does not support", error);
				return err('unsupportedVersion');
			}
			console.error("Failed to sync with remote data", error);
			return err('mergeFailed');
		}
	}, [privateData, unlocked, assertKeystoreOpen, storeLocally, userHandleB64u, onEncrypt, setCalculatedWalletState, onDecrypt]);

	const storeSessionCopy = useCallback(async (userHandleB64u: string): Promise<void> => {
		const privateData = await assertKeystoreOpen();
		const [content] = await keystore.openPrivateData(privateData, onDecrypt);
		const local = await keystore.toSessionCopy(privateData, content, onEncryptForSession);
		await writePrivateDataOnIdb(local, userHandleB64u);
		await writeOfflineCopy(local, userHandleB64u);
		setPrivateData(local);
	}, [assertKeystoreOpen, onDecrypt, onEncryptForSession, writePrivateDataOnIdb, writeOfflineCopy, setPrivateData]);

	const exportToWscdContainer = useCallback(async (): Promise<WscdContainer> => {
		const keypairs = calculatedWalletState?.keypairs ?? [];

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
	}, [calculatedWalletState]);

	const importFromWscdContainer = useCallback(
		async (container: ExportedWscdContainer): Promise<[{}, EncryptedContainer, CommitCallback]> => {
			let [walletStateContainer, ,] = await openPrivateData();
			walletStateContainer = await foldOldEventsIntoBaseState(walletStateContainer);

			const existing = new Set(foldState(walletStateContainer).keypairs.map((k) => k.kid));
			const toAdd = container.keys.filter((k) => !existing.has(k.kid));
			if (toAdd.length === 0) {
				return [{}, await assertKeystoreOpen(), async () => {}];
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
				const { newContainer } = await keystore.updateWalletState(
					originalContainer,
					walletStateContainer,
					onEncrypt,
					onDecrypt,
				);
				return [{}, newContainer];
			});
		},
		[editPrivateData, openPrivateData, assertKeystoreOpen, onEncrypt, onDecrypt],
	);


	return useMemo(() => ({
		isOpen,
		close,
		initPrf,
		addPrf,
		deletePrf,
		unlockPrf,
		getPrfKeyFromSession,
		storeSessionCopy,
		readLocalCopy,
		getCachedUsers,
		forgetCachedUser,
		updateCachedUserDisplayName,
		updateCachedUserTenant,
		getUserHandleB64u,
		getCalculatedWalletState,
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
		getPrfKeyFromSession,
		storeSessionCopy,
		readLocalCopy,
		getCachedUsers,
		forgetCachedUser,
		updateCachedUserDisplayName,
		updateCachedUserTenant,
		getUserHandleB64u,
		getCalculatedWalletState,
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
