import type {
	ExportedWscdContainer,
	WscdContainer,
} from '@/lib/wscd-manager';
import {
	CurrentSchema,
	foldState,
} from '@/services/WalletStateSchema';
import type {
	IssuedCredential,
	PasskeyPrf,
	PendingActivation,
	RegistrationData,
	ServerPrivateData,
	Presentation,
	PrivateDataAction,
	PrivateDataOptions,
	UnverifiedPasskey,
	PrivateDataSession,
	TrustedPasskey,
} from './types';
import type { PrivateDataManager } from './PrivateDataManager';
import type { PrivateDataLocalStore } from './PrivateDataLocalStore';
import type { PrivateDataApiClient } from './PrivateDataApiClient';
import {
	PRIVATE_DATA_AAD,
	PrivateDataError,
	PrivateDataNetworkError,
} from './resources';
import {
	applyAction,
	decryptContainer,
	encryptContainer,
	encryptForPasskeys,
	encryptNewContainer,
	exportToWscdContainer,
	openContainers,
	parseContainer,
	uploadContainers,
} from './container';
import { notify } from '@/context/notifier';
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
	): Promise<void> {
		await this.#apply({ type: 'store_credentials', credentials });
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
		await this.#enqueue(async () => {
			const session = this.#requireSession();

			await this.#manager.authorize(
				trustedPasskey.credentialId,
				trustedPasskey.prfOutput,
			);

			const passkeys = await this.#manager.addPasskey(
				passkey.credentialId,
				passkey.prfInput,
				passkey.prfOutput,
			);

			await this.#encryptForPasskeys(session, passkeys);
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
		await this.#enqueue(async () => {
			const session = this.#requireSession();

			await this.#manager.authorize(
				trustedPasskey.credentialId,
				trustedPasskey.prfOutput,
			);

			const passkeys = await this.#manager.removePasskey(credentialId);

			// Removing this session's own passkey locks the manager.
			if (!this.#manager.userId) {
				this.#session = null;
				this.#notifyListeners();
				return;
			}

			await this.#encryptForPasskeys(session, passkeys);
		});

		void this.#settled(this.#flushUpload());
	}

	public exportToWscdContainer(): WscdContainer {
		return exportToWscdContainer(this.#session?.state.keypairs ?? []);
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
	 * Only reads what is stored about the account, because nothing is open
	 * before login.
	 */
	public async passkeysForPrompt(
		userId: string,
	): Promise<UnverifiedPasskey[]> {
		return this.#manager.passkeysForPrompt(userId);
	}

	/**
	 * Split from `activate`, because the user ID is assigned after the first
	 * step and the initial data are registered.
	 */
	public async prepare(passkey: PasskeyPrf): Promise<RegistrationData> {
		return await this.#enqueue(async () => {
			const created = await this.#manager.create(
				passkey.credentialId,
				passkey.prfInput,
				passkey.prfOutput,
			);

			const events =
				CurrentSchema.WalletStateOperations.initialWalletStateContainer();

			const initialData = await encryptNewContainer(
				events,
				passkey,
				this.#encrypt.bind(this),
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
				parseContainer(pending.initialData),
				pending.events,
				this.#encryptForSession.bind(this),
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
	 * `serverCopy` is `null` when the user logs in offline.
	 */
	public async open(
		userId: string,
		passkey: PasskeyPrf,
		serverCopy: ServerPrivateData | null,
	): Promise<void> {
		await this.#enqueue(async () => {
			await this.#manager.unlock(
				userId,
				passkey.credentialId,
				passkey.prfOutput,
			);

			const local = await this.#localStore.readLocal(userId);
			const opened = await openContainers({
				serverCopy: serverCopy?.data ?? null,
				local,
				decrypt: this.#decrypt.bind(this),
				encryptForSession: this.#encryptForSession.bind(this),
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

			if (opened.unsynced.length > 0) notify('offlineChangesWaiting');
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

			const decrypted = await decryptContainer(
				local.container,
				this.#decrypt.bind(this),
			);

			this.#setSession(userId, decrypted.events);

			if (local.pendingUpload) void this.#settled(this.#flushUpload());
		});
	}

	/**
	 * Keeps the local record, so that the user can log in offline.
	 */
	public async close(): Promise<void> {
		await this.#enqueue(async () => {
			try {
				await this.#manager.lock();
			} finally {
				this.#session = null;

				this.#notifyListeners();
			}
		});
	}

	public async forgetUser(userId: string): Promise<void> {
		if (this.#session?.userId === userId) await this.close();

		await this.#manager.forgetUser(userId);
	}

	/**
	 * The upload is not awaited, so that offline does not fail the action.
	 */
	async #apply(action: PrivateDataAction): Promise<void> {
		await this.#enqueue(() => this.#save(action));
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
			parseContainer(local.container),
			events,
			this.#encryptForSession.bind(this),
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
	 * Re-encrypts the local data for the new set of passkeys, and marks it for
	 * upload, so that the server copy follows.
	 *
	 * @todo Remove with the move to Yrs, where access extensions add passkeys
	 * without encrypting everything again.
	 */
	async #encryptForPasskeys(
		session: PrivateDataSession,
		passkeys: TrustedPasskey[],
	): Promise<void> {
		const local = await this.#localStore.readLocal(session.userId);
		if (!local) {
			throw new PrivateDataError('no_local_data', 'No local data to update');
		}

		const container = await encryptForPasskeys(
			local.container,
			session.events,
			passkeys,
			this.#encryptForSession.bind(this),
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
			if (!local?.pendingUpload) return;

			try {
				await this.#uploadPendingPermit();

				const uploaded = await uploadContainers({
					apiClient: this.#apiClient,
					local,
					events: session.events,
					decrypt: this.#decrypt.bind(this),
					encrypt: this.#encrypt.bind(this),
					encryptForSession: this.#encryptForSession.bind(this),
				});

				await this.#localStore.writeLocal(session.userId, uploaded.local);

				if (uploaded.events !== session.events) {
					this.#setSession(session.userId, uploaded.events);
				}
			} catch (error) {
				// Nothing awaits the upload, so the error would be lost otherwise.
				logger.error('Private data upload failed', error);
			}
		});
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

	#decrypt(ciphertext: Uint8Array): Promise<Uint8Array> {
		return this.#manager.decrypt(ciphertext, PRIVATE_DATA_AAD);
	}

	#encrypt(plaintext: Uint8Array): Promise<Uint8Array> {
		return this.#manager.encrypt(plaintext, PRIVATE_DATA_AAD);
	}

	/**
	 * Encrypts for this session and the trusted passkeys only, so that a
	 * passkey can open the local copy at an offline login.
	 */
	#encryptForSession(plaintext: Uint8Array): Promise<Uint8Array> {
		return this.#manager.encryptForSession(plaintext, PRIVATE_DATA_AAD);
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
