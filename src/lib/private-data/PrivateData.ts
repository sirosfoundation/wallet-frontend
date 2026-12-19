import type { ExportedWscdContainer } from '@/lib/wscd-manager';
import type { CurrentSchema } from '@/services/WalletStateSchema';
import type {
	IssuedCredential,
	PasskeyPrf,
	Presentation,
	PrivateDataOptions,
	PrivateDataSession,
} from './types';
import type { PrivateDataManager } from './PrivateDataManager';
import type { PrivateDataLocalStore } from './PrivateDataLocalStore';
import type { PrivateDataApiClient } from './PrivateDataApiClient';
import { PrivateDataError } from './resources';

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

	constructor({ manager, localStore, apiClient }: PrivateDataOptions) {
		this.#manager = manager;
		this.#localStore = localStore;
		this.#apiClient = apiClient;
	}

	// ===========================================================================
	// Reads
	// ===========================================================================

	public get isOpen(): boolean {
		return this.#session !== null;
	}

	public get credentials(): readonly CurrentSchema.WalletStateCredential[] {
		return this.#session?.state.credentials ?? NONE;
	}

	public get presentations():
		readonly CurrentSchema.WalletStatePresentation[] {
		return this.#session?.state.presentations ?? NONE;
	}

	public get settings(): CurrentSchema.WalletStateSettings | null {
		return this.#session?.state.settings ?? null;
	}

	public get keypairs(): readonly CurrentSchema.WalletStateKeypair[] {
		return this.#session?.state.keypairs ?? NONE;
	}

	/**
	 * For `useSyncExternalStore`.
	 */
	public subscribe(listener: () => void): () => void {
		this.#listeners.add(listener);

		return () => {
			this.#listeners.delete(listener);
		};
	}

	// ===========================================================================
	// Actions
	// ===========================================================================

	public storeIssuedCredentials(
		credentials: IssuedCredential[],
	): Promise<void> {
		throw new Error('not implemented');
	}

	public deleteCredential(batchId: number): Promise<void> {
		throw new Error('not implemented');
	}

	public recordPresentation(presentations: Presentation[]): Promise<void> {
		throw new Error('not implemented');
	}

	public changeSettings(
		settings: Partial<CurrentSchema.WalletStateSettings>,
	): Promise<void> {
		throw new Error('not implemented');
	}

	/**
	 * Not an `#apply`: the events stay the same, only their recipients change.
	 */
	public addPasskey(passkey: PasskeyPrf): Promise<void> {
		throw new Error('not implemented');
	}

	/**
	 * Re-encrypts, so that the removed passkey cannot read later versions.
	 */
	public removePasskey(credentialId: Uint8Array): Promise<void> {
		throw new Error('not implemented');
	}

	public importWalletKeys(container: ExportedWscdContainer): Promise<void> {
		throw new Error('not implemented');
	}

	// ===========================================================================
	// Session management
	// ===========================================================================

	/**
	 * Split from `activate`, because the user ID is assigned after the first
	 * step is registered.
	 */
	public prepare(passkey: PasskeyPrf): Promise<Uint8Array> {
		throw new Error('not implemented');
	}

	public activate(userId: string): Promise<void> {
		throw new Error('not implemented');
	}

	/**
	 * Merges both copies, because either can hold changes the other lacks.
	 * `serverCopy` is `null` when offline.
	 */
	public open(
		userId: string,
		passkey: PasskeyPrf,
		serverCopy: Uint8Array | null,
	): Promise<void> {
		throw new Error('not implemented');
	}

	public resume(): Promise<void> {
		throw new Error('not implemented');
	}

	public close(): Promise<void> {
		throw new Error('not implemented');
	}

	public forgetUser(userId: string): Promise<void> {
		throw new Error('not implemented');
	}

	/**
	 * Runs one call at a time, so that concurrent calls do not overwrite each
	 * other. The upload is not awaited, so that offline does not fail it.
	 */
	async #apply(events: CurrentSchema.WalletSessionEvent[]): Promise<void> {
		const saved = this.#queue.then(() => this.#save(events));
		this.#queue = settled(saved);

		await saved;
	}

	async #save(events: CurrentSchema.WalletSessionEvent[]): Promise<void> {
		const session = this.#requireSession();

		// 1. Add the events and fold the new state.
		// 2. Encrypt through the manager.
		// 3. writeLocal with pendingUpload: true.
		// 4. Replace `#session` only now, so that memory matches what is saved.
		// 5. Notify the listeners.
		// 6. Start `#flushUpload` without awaiting it.
		throw new Error('not implemented');
	}

	#requireSession(): PrivateDataSession {
		if (!this.#session) {
			throw new PrivateDataError('not_open', 'No private data is open');
		}

		return this.#session;
	}

	/**
	 * @todo Replace with the outbox.
	 */
	async #flushUpload(): Promise<void> {
		throw new Error('not implemented');
	}
}

/**
 * Shared, because a new array per read makes React render forever.
 */
const NONE: readonly never[] = Object.freeze<never[]>([]);

/**
 * Keeps the queue going after a failed call.
 */
async function settled(promise: Promise<unknown>): Promise<void> {
	try {
		await promise;
	} catch {
		// The caller of the failed call receives the error.
	}
}
