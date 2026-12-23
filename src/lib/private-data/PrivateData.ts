import type {
	ExportedWscdContainer,
	WscdContainer,
} from '@/lib/wscd-manager';
import {
	CurrentSchema,
	foldState,
} from '@/services/WalletStateSchema';
import type {
	ExtensionEntry,
	IssuedCredential,
	StoreCredentialsOptions,
	PasskeyPrf,
	PendingActivation,
	RegistrationData,
	Presentation,
	PrivateDataAction,
	PrivateDataOptions,
	UnverifiedPasskey,
	PrivateDataSession,
	OnDecrypt,
	OnEncrypt,
	OnEncryptForSession,
} from './types';
import type { PrivateDataManager } from './PrivateDataManager';
import type { PrivateDataLocalStore } from './PrivateDataLocalStore';
import type { PrivateDataApiClient } from './PrivateDataApiClient';
import {
	isCannotDecrypt,
	isPermitExpired,
	privateDataAad,
	PrivateDataError,
	PrivateDataNetworkError,
} from './resources';
import {
	applyAction,
	decryptContainer,
	encryptContainer,
	exportToWscdContainer,
	openContainers,
	uploadContainers,
} from './container';
import { toast } from '@/context/toaster';
import { AuthError } from '@/lib/auth';
import { logger } from '@/logger';

/**
 * Owns the user's wallet data for the current session. Callers change the
 * data only through actions, so that saving, encryption, and upload are done
 * in one place and cannot be skipped.
 */
export class PrivateData {
	#manager: PrivateDataManager;
	#localStore: PrivateDataLocalStore;
	#apiClient: PrivateDataApiClient;

	#session: PrivateDataSession | null = null;

	#needsPasskey = false;

	#listeners: Set<() => void> = new Set();

	#queue: Promise<void> = Promise.resolve();

	#pendingActivation: PendingActivation | null = null;

	constructor({ manager, localStore, apiClient }: PrivateDataOptions) {
		this.#manager = manager;
		this.#localStore = localStore;
		this.#apiClient = apiClient;
	}

	// ===========================================================================
	// Reads
	// ===========================================================================

	public get state(): CurrentSchema.WalletState | null {
		return this.#session?.state ?? null;
	}

	/**
	 * True when the server copy is not encrypted for this session, so that
	 * only a login with a passkey can merge it. Opening again clears it.
	 */
	public get needsPasskey(): boolean {
		return this.#needsPasskey;
	}

	public subscribe(listener: () => void): () => void {
		this.#listeners.add(listener);

		return () => {
			this.#listeners.delete(listener);
		};
	}

	// ===========================================================================
	// Actions
	// ===========================================================================

	public async storeIssuedCredentials(
		credentials: IssuedCredential[],
		{ extensions = [], replacesBatchId }: StoreCredentialsOptions = {},
	): Promise<void> {
		await this.#apply({
			type: 'store_credentials',
			credentials,
			extensions,
			replacesBatchId,
		});
	}

	public async deleteCredential(batchId: number): Promise<void> {
		await this.#apply({ type: 'delete_credential', batchId });
	}

	public async recordPresentation(
		presentations: Presentation[],
	): Promise<void> {
		await this.#apply({ type: 'record_presentation', presentations });
	}

	public async changeSettings(
		settings: Partial<CurrentSchema.WalletStateSettings>,
	): Promise<void> {
		await this.#apply({ type: 'change_settings', settings });
	}

	public async setExtensions(entries: ExtensionEntry[]): Promise<void> {
		await this.#apply({ type: 'set_extensions', entries });
	}

	// ===========================================================================
	// Management
	// ===========================================================================

	/**
	 * Not an `#apply`: the events stay the same, only their recipients change.
	 *
	 * @param trustedPasskey must already be trusted, because only a trusted passkey
	 * can sign the change to the chain.
	 */
	public async addPasskey(
		passkey: PasskeyPrf,
		trustedPasskey: PasskeyPrf,
	): Promise<void> {
		await this.#enqueueChange(async () => {
			const session = this.#requireSession();

			await this.#manager.authorize(
				trustedPasskey.credentialId,
				trustedPasskey.prfOutput,
			);

			await this.#manager.addPasskey(
				passkey.credentialId,
				passkey.prfInput,
				passkey.prfOutput,
			);

			await this.#encryptForPasskeys(session);
		});

		void this.#settled(this.#flushUpload());
	}

	/**
	 * `trustedPasskey` must already be trusted, because only a trusted passkey
	 * can sign the change to the chain.
	 */
	public async removePasskey(
		credentialId: Uint8Array,
		trustedPasskey: PasskeyPrf,
	): Promise<void> {
		await this.#enqueueChange(async () => {
			const session = this.#requireSession();

			await this.#manager.authorize(
				trustedPasskey.credentialId,
				trustedPasskey.prfOutput,
			);

			await this.#manager.removePasskey(credentialId);

			await this.#encryptForPasskeys(session);
		});

		void this.#settled(this.#flushUpload());
	}

	public exportToWscdContainer(): WscdContainer {
		return exportToWscdContainer(this.#requireSession().state.keypairs);
	}

	public async importFromWscdContainer(
		container: ExportedWscdContainer,
	): Promise<void> {
		await this.#apply({ type: 'import_from_wscd_container', container });
	}

	// ===========================================================================
	// Session management
	// ===========================================================================

	/**
	 * Fetches the chain when online, so that passkeys added on other devices
	 * are included, and falls back to what is stored on this device.
	 */
	public async passkeysForPrompt(
		userId: string,
	): Promise<UnverifiedPasskey[]> {
		try {
			return await this.#manager.passkeysForPrompt(userId);
		} catch (error) {
			if (!(error instanceof AuthError) || error.code !== 'session_expired') {
				throw error;
			}

			await this.#apiClient.recoverSession();

			return await this.#manager.passkeysForPrompt(userId);
		}
	}

	/**
	 * Split from `activate`, because the account exists only after the first
	 * step and the initial data are registered.
	 *
	 * @param userId is known from the user handle before the account exists.
	 */
	public async prepare(
		userId: string,
		passkey: PasskeyPrf,
	): Promise<RegistrationData> {
		return await this.#enqueue(async () => {
			const created = await this.#manager.create(
				passkey.credentialId,
				passkey.prfInput,
				passkey.prfOutput,
			);

			const events =
				CurrentSchema.WalletStateOperations.initialWalletStateContainer();

			const initialData = await encryptContainer(
				userId,
				events,
				this.#encryptFor(userId),
			);

			this.#pendingActivation = {
				activate: created.activate,
				events,
				initialData,
			};

			return {
				firstStep: created.firstStep,
				initialData,
			};
		});
	}

	public async activate(userId: string): Promise<void> {
		const pending = this.#pendingActivation;
		if (!pending) {
			throw new PrivateDataError('not_prepared', 'No prepared data');
		}

		this.#pendingActivation = null;

		await this.#enqueue(async () => {
			await pending.activate(userId);

			const container = await encryptContainer(
				userId,
				pending.events,
				this.#encryptForSessionFor(userId),
			);

			// The registration does not return the etag, and without it the
			// first upload would have to open the server copy first.
			// @todo Not ideal: this fetches the whole copy just for its etag.
			// Have register-finish return `X-Private-Data-ETag` instead.
			const server = await this.#apiClient.getPrivateData();

			await this.#localStore.writeLocal(userId, {
				container,
				pendingUpload: false,
				etag: server?.etag ?? null,
				unsynced: [],
			});

			this.#setSession(userId, pending.events);
		});
	}

	/**
	 * Offline, the login opens from the local copy only.
	 */
	public async open(
		userId: string,
		passkey: PasskeyPrf,
		{ isOnline }: { isOnline: boolean },
	): Promise<void> {
		await this.#enqueue(async () => {
			const serverCopy = isOnline
				? await this.#apiClient.getPrivateData()
				: null;

			await this.#manager.unlock(
				userId,
				passkey.credentialId,
				passkey.prfOutput,
			);

			const local = await this.#localStore.readLocal(userId);
			const opened = await openContainers({
				userId,
				serverCopy: serverCopy?.data ?? null,
				local,
				decrypt: this.#decryptFor(userId),
				encryptForSession: this.#encryptForSessionFor(userId),
			});

			await this.#localStore.writeLocal(userId, {
				container: opened.container,
				// The merge includes the server copy, so its etag is the one the
				// next upload must match.
				etag: serverCopy?.etag ?? local?.etag ?? null,
				pendingUpload: opened.pendingUpload,
				unsynced: opened.unsynced,
			});

			this.#setSession(userId, opened.events);
			this.#setNeedsPasskey(false);

			if (opened.unsynced.length > 0) toast('offlineChangesWaiting');
			if (opened.pendingUpload) void this.#settled(this.#flushUpload());
		});
	}

	public async resume(): Promise<void> {
		await this.#enqueue(async () => {
			await this.#manager.resume();

			const userId = this.#manager.userId;
			if (!userId) return;

			const local = await this.#localStore.readLocal(userId);
			// Without data to open, a session would be unlocked but empty.
			if (!local) {
				await this.#manager.lock();
				return;
			}

			const events = await decryptContainer(
				local.container,
				this.#decryptFor(userId),
			);

			this.#setSession(userId, events);

			// Also publishes a permit still pending from an offline login.
			void this.#settled(this.#flushUpload());
		});
	}

	/**
	 * Merges changes made on other devices.
	 *
	 * @todo Remove with the move to Yrs, where the worker keeps the document
	 * in sync on its own.
	 */
	public async refresh(): Promise<void> {
		await this.#enqueue(async () => {
			const session = this.#session;
			if (!session) return;

			try {
				// First, so that other devices encrypt for this session too.
				await this.#uploadPendingPermit();

				const local = await this.#localStore.readLocal(session.userId);
				if (!local) return;

				const server = await this.#apiClient.getPrivateData();

				// An unchanged copy has nothing to merge, but a failed upload
				// leaves the etag unchanged too, so it is retried here.
				if (!server || server.etag === local.etag) {
					if (local.pendingUpload) void this.#settled(this.#flushUpload());
					return;
				}

				const merged = await openContainers({
					userId: session.userId,
					serverCopy: server.data,
					local,
					decrypt: this.#decryptFor(session.userId),
					encryptForSession: this.#encryptForSessionFor(session.userId),
				});

				await this.#localStore.writeLocal(session.userId, {
					container: merged.container,
					etag: server.etag,
					pendingUpload: merged.pendingUpload,
					unsynced: merged.unsynced,
				});

				this.#setSession(session.userId, merged.events);

				if (merged.pendingUpload) void this.#settled(this.#flushUpload());
			} catch (error) {
				this.#handleSyncError(error, 'Private data refresh failed');
			}
		});
	}

	/**
	 * Waits for pending changes to reach the server, for example before leaving
	 * the app. Offline, or when the upload fails, they stay pending.
	 */
	public async flush(): Promise<void> {
		await this.#flushUpload();
	}

	/**
	 * Keeps the local record, so that the user can log in offline.
	 */
	public async close(): Promise<void> {
		await this.#enqueue(() => this.#closeSession());
	}

	public async forgetUser(userId: string): Promise<void> {
		await this.#enqueue(async () => {
			if (this.#session?.userId === userId) await this.#closeSession();

			await this.#manager.forgetUser(userId);
		});
	}

	public async hasUnsyncedChanges(userId: string): Promise<boolean> {
		const local = await this.#localStore.readLocal(userId);
		if (!local) return false;

		return local.pendingUpload || local.unsynced.length > 0;
	}

	async #closeSession(): Promise<void> {
		try {
			await this.#manager.lock();
		} finally {
			this.#session = null;
			this.#needsPasskey = false;

			this.#notifyListeners();
		}
	}

	/**
	 * The upload is not awaited, so that offline does not fail the action.
	 * An expired permit still fails it, but also asks for a passkey, so that
	 * the user can sign in and try again.
	 */
	async #apply(action: PrivateDataAction): Promise<void> {
		await this.#enqueueChange(() => this.#save(action));
	}

	async #enqueueChange(task: () => Promise<void>): Promise<void> {
		try {
			await this.#enqueue(task);
		} catch (error) {
			if (isPermitExpired(error)) this.#setNeedsPasskey(true);
			throw error;
		}
	}

	/**
	 * Runs one task at a time, so that a save cannot finish after a close
	 * and bring the session back, and two saves cannot overwrite each other.
	 */
	async #enqueue<T>(task: () => Promise<T>): Promise<T> {
		const result = this.#queue.then(task);
		this.#queue = this.#settled(result);

		return result;
	}

	/**
	 * Replaces `#session` only after the write, so that memory never shows
	 * data that was not saved.
	 *
	 * @todo Replace with the move to Yrs, where the worker saves changes.
	 */
	async #save(action: PrivateDataAction): Promise<void> {
		const session = this.#requireSession();

		const local = await this.#localStore.readLocal(session.userId);
		if (!local) {
			throw new PrivateDataError('no_local_data', 'No local data to update');
		}

		const events = await applyAction(session.events, session.state, action);

		const container = await encryptContainer(
			session.userId,
			events,
			this.#encryptForSessionFor(session.userId),
		);

		await this.#localStore.writeLocal(session.userId, {
			...local,
			container,
			pendingUpload: true,
		});

		this.#setSession(session.userId, events);

		void this.#settled(this.#flushUpload());
	}

	/**
	 * Re-encrypts the local data, so that it follows the new set of passkeys,
	 * and marks it for upload, so that the server copy follows too.
	 *
	 * @todo Remove with the move to Yrs, where access extensions add passkeys
	 * without encrypting everything again.
	 */
	async #encryptForPasskeys(session: PrivateDataSession): Promise<void> {
		const local = await this.#localStore.readLocal(session.userId);
		if (!local) {
			throw new PrivateDataError('no_local_data', 'No local data to update');
		}

		const container = await encryptContainer(
			session.userId,
			session.events,
			this.#encryptForSessionFor(session.userId),
		);

		await this.#localStore.writeLocal(session.userId, {
			...local,
			container,
			pendingUpload: true,
		});
	}

	#setSession(
		userId: string,
		events: CurrentSchema.WalletStateContainer,
	): void {
		this.#session = { userId, events, state: foldState(events) };
		this.#notifyListeners();
	}

	#notifyListeners(): void {
		for (const listener of this.#listeners) listener();
	}

	#requireSession(): PrivateDataSession {
		if (!this.#session) {
			throw new PrivateDataError('not_open', 'No private data is open');
		}

		return this.#session;
	}

	/**
	 * Runs in the queue, so that no save runs between reading and writing
	 * the local data.
	 *
	 * @todo Replace with the outbox.
	 */
	async #flushUpload(): Promise<void> {
		await this.#enqueue(async () => {
			const session = this.#session;
			if (!session) return;

			const local = await this.#localStore.readLocal(session.userId);

			try {
				await this.#uploadPendingPermit();
				if (!local?.pendingUpload) return;

				const uploaded = await uploadContainers({
					userId: session.userId,
					apiClient: this.#apiClient,
					local,
					events: session.events,
					decrypt: this.#decryptFor(session.userId),
					encrypt: this.#encryptFor(session.userId),
					encryptForSession: this.#encryptForSessionFor(session.userId),
				});

				await this.#localStore.writeLocal(session.userId, uploaded.local);

				if (uploaded.events !== session.events) {
					this.#setSession(session.userId, uploaded.events);
				}
			} catch (error) {
				this.#handleSyncError(error, 'Private data upload failed');
			}
		});
	}

	/**
	 * Nothing awaits a sync, so its errors are reported here instead of being
	 * thrown. A server copy this session cannot open needs a passkey.
	 */
	#handleSyncError(error: unknown, message: string): void {
		if (error instanceof PrivateDataNetworkError) return;

		if (isCannotDecrypt(error) || isPermitExpired(error)) {
			this.#setNeedsPasskey(true);
			return;
		}

		if (error instanceof AuthError && error.code === 'session_expired') {
			void this.#settled(this.#recoverSessionAndSync());
			return;
		}

		logger.error(message, error);
	}

	/**
	 * Runs outside the queue, because the recovery login opens the private
	 * data again, which needs the queue. The changes stay pending until then.
	 */
	async #recoverSessionAndSync(): Promise<void> {
		await this.#apiClient.recoverSession();
		await this.#flushUpload();
	}

	#setNeedsPasskey(needsPasskey: boolean): void {
		if (this.#needsPasskey === needsPasskey) return;

		this.#needsPasskey = needsPasskey;
		this.#notifyListeners();
	}

	/**
	 * Publishes the permit of a session started offline before the data, so
	 * that other devices also encrypt for this session. While offline it
	 * stays pending for the next upload.
	 */
	async #uploadPendingPermit(): Promise<void> {
		try {
			await this.#manager.uploadPendingPermit();
		} catch (error) {
			if (!(error instanceof PrivateDataNetworkError)) throw error;
		}
	}

	#decryptFor(userId: string): OnDecrypt {
		return (ciphertext) =>
			this.#manager.decrypt(ciphertext, privateDataAad(userId));
	}

	#encryptFor(userId: string): OnEncrypt {
		return (plaintext) =>
			this.#manager.encrypt(plaintext, privateDataAad(userId));
	}

	/**
	 * Encrypts for this session and the trusted passkeys only, so that a
	 * passkey can open the local copy at an offline login.
	 */
	#encryptForSessionFor(userId: string): OnEncryptForSession {
		return (plaintext) =>
			this.#manager.encryptForSession(plaintext, privateDataAad(userId));
	}

	/**
	 * Keeps the queue going after a failed call.
	 */
	async #settled(promise: Promise<unknown>): Promise<void> {
		try {
			await promise;
		} catch {
			// The caller of the failed call receives the error.
		}
	}
}
