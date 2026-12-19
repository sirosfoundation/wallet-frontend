import {
	WorkerMessage,
	WorkerResponse,
	ActivateCreated,
	TrustedPasskey,
} from './types';
import { PrivateDataSessionState } from './PrivateDataSessionState';
import Worker from './worker?worker';
import { byteArrayEquals, SendToWorker, toBase64Url, WorkerClient } from '../utils';
import { PrivateDataApiClient } from './PrivateDataApiClient';
import { logger } from '@/logger';
import { deleteKnownUser, getKnownUser, updateKnownUser } from '../known-users';
import { PERMIT_UPLOAD_PENDING_KEY, PrivateDataNetworkError, WorkerError } from './resources';

export type PrivateDataManagerOptions = {
	sessionStorage: Storage;
	localStorage: Storage;
	apiClient: PrivateDataApiClient;
};

export class PrivateDataManager {
	#localStorage: Storage;
	#sessionStorage: Storage;
	#sessionState: PrivateDataSessionState | null = null;
	#apiClient: PrivateDataApiClient;
	#worker: WorkerClient<WorkerMessage, WorkerResponse>;
	#resumed: Promise<void> | null = null;

	constructor({
		localStorage,
		sessionStorage,
		apiClient,
	}: PrivateDataManagerOptions) {
		this.#localStorage = localStorage;
		this.#sessionStorage = sessionStorage;
		this.#apiClient = apiClient;

		this.#worker = new WorkerClient<WorkerMessage, WorkerResponse>({
			createWorker: () => new Worker(),
			timeoutMs: 5000,
			startup: {
				message: {
					action: 'ping'
				},
				timeoutMs: 10_000,
			},
			isFatal: (e) => e.code === 'wasm_panic' || e.code === 'wasm_init_failed',
			restore: this.#restoreWorker.bind(this),
		});
	}

	public get userId() {
		return this.#sessionState?.userId;
	}

	/**
	 * Ping the worker to check if it's alive.
	 */
	public async ping() {
		return await this.#worker.send({ action: 'ping' });
	}

	public async create(
		credentialId: Uint8Array,
		prfInput: Uint8Array,
		prfOutput: Uint8Array,
	): Promise<{ firstStep: Uint8Array; activate: ActivateCreated }> {
		await this.#worker.send({ action: 'reset' });

		const chain = await this.#worker.send({
			action: 'chain.create',
			credentialId,
			prfInput,
			prfOutput,
		});

		if (!chain.firstStep) throw new Error('No first step');

		const activate: ActivateCreated = async (userId) => {
			await this.#startSession(
				userId,
				credentialId,
				chain.headHash,
				chain.trustedPasskeys,
			);
		};

		return { firstStep: chain.firstStep, activate };
	}

	public async unlock(
		userId: string,
		credentialId: Uint8Array,
		prfOutput: Uint8Array,
	) {
		const previousPermitHash = this.#sessionState?.permitHash;

		await this.#worker.send({ action: 'reset' });

		const chain = await this.#loadChain(userId, credentialId, prfOutput);

		await this.#startSession(
			userId,
			credentialId,
			chain.headHash,
			chain.trustedPasskeys,
		);

		if (previousPermitHash) await this.#deletePermit(previousPermitHash);
	}

	public async authorize(credentialId: Uint8Array, prfOutput: Uint8Array) {
		const userId = this.#sessionState?.userId;
		if (!userId) throw new WorkerError('no_session', 'No active session');

		await this.#loadChain(userId, credentialId, prfOutput);
	}

	public async resume() {
		const restoring = this.#restoreWorker(this.#worker.send.bind(this.#worker));

		// A rejection kept here would fail every later call.
		this.#resumed = (async () => {
			try {
				await restoring;
			} catch {}
		})();

		await restoring;
	}

	public async lock() {
		const permitHash = this.#sessionState?.permitHash
			?? PrivateDataSessionState.fromStorage(this.#sessionStorage)?.permitHash;

		try {
			await this.#worker.send({ action: 'reset' });
		} finally {
			this.#sessionState = null;

			if (permitHash) await this.#deletePermit(permitHash);

			PrivateDataSessionState.clear(this.#sessionStorage);
			this.#sessionStorage.removeItem(PERMIT_UPLOAD_PENDING_KEY);
		}
	}

	public async encrypt(
		plaintext: Uint8Array,
		externalAad: Uint8Array,
	): Promise<Uint8Array> {
		await this.#resumed;

		const permits = this.#sessionState
			? await this.#permitsForEncrypt(this.#sessionState.permit)
			: [];

		const result = await this.#encrypt(plaintext, externalAad, permits);

		return result;
	}

	public async decrypt(
		ciphertext: Uint8Array,
		externalAad: Uint8Array,
	): Promise<Uint8Array> {
		await this.#resumed;

		const result = await this.#worker.send({
			action: 'decrypt',
			ciphertext,
			externalAad,
		});

		return result;
	}

	public async encryptForSession(
		plaintext: Uint8Array,
		externalAad: Uint8Array,
	): Promise<Uint8Array> {
		await this.#resumed;

		const permit = this.#sessionState?.permit;
		if (!permit) throw new WorkerError('no_session', 'No active session');

		// TODO: check the permit validity, refresh or throw.

		const result = await this.#encrypt(plaintext, externalAad, [permit]);

		return result;
	}

	public async addPasskey(
		credentialId: Uint8Array,
		prfInput: Uint8Array,
		prfOutput: Uint8Array,
	): Promise<TrustedPasskey[]> {
		const userId = this.#sessionState?.userId;
		if (!userId) throw new WorkerError('no_session', 'No active session');

		try {
			const step = await this.#worker.send({
				action: 'chain.next_step_add',
				credentialId,
				prfInput,
				prfOutput,
			});

			await this.#apiClient.uploadChainStep(step);

			const info = await this.#worker.send({ action: 'chain.append', step });

			updateKnownUser(this.#localStorage, userId, (knownUser) => ({
				...knownUser,
				passkeys: info.trustedPasskeys.map(({ credentialId, prfInput }) => ({
					credentialId,
					prfInput,
				})),
				headHash: info.headHash,
			}));

			return info.trustedPasskeys;
		} finally {
			await this.#worker.send({
				action: 'chain.deauthorize',
				credentialId: this.#sessionState.credentialId,
			});
		}
	}

	public async removePasskey(
		credentialId: Uint8Array,
	): Promise<TrustedPasskey[]> {
		const userId = this.#sessionState?.userId;
		if (!userId) throw new WorkerError('no_session', 'No active session');

		try {
			// The session would lose access in the middle of the change.
			if (byteArrayEquals(credentialId, this.#sessionState.credentialId)) {
				throw new WorkerError('active_passkey', 'Cannot remove own passkey');
			}

			const step = await this.#worker.send({
				action: 'chain.next_step_remove',
				credentialId,
			});

			await this.#apiClient.uploadChainStep(step);

			const info = await this.#worker.send({ action: 'chain.append', step });

			updateKnownUser(this.#localStorage, userId, (knownUser) => ({
				...knownUser,
				passkeys: info.trustedPasskeys.map(({ credentialId, prfInput }) => ({
					credentialId,
					prfInput,
				})),
				headHash: info.headHash,
			}));

			return info.trustedPasskeys;
		} finally {
			await this.#worker.send({
				action: 'chain.deauthorize',
				credentialId: this.#sessionState.credentialId,
			});
		}
	}

	public async passkeysForPrompt(userId: string) {
		const steps = await this.#fetchSteps();

		if (!steps) {
			const known = getKnownUser(this.#localStorage, userId)?.passkeys ?? [];
			if (known.length > 0) return known;
		}

		return await this.#worker.send({
			action: 'chain.unverified_passkeys',
			steps,
			userId,
		});
	}

	/**
	 * Uploads the permit of a session started offline. Call when back online.
	 */
	public async uploadPendingPermit() {
		await this.#resumed;
		const permit = this.#sessionState?.permit;
		if (!permit || this.#sessionStorage.getItem(PERMIT_UPLOAD_PENDING_KEY) === null) return;

		await this.#apiClient.uploadPermit(permit);
		this.#sessionStorage.removeItem(PERMIT_UPLOAD_PENDING_KEY);
	}

	public async forgetUser(userId: string) {
		deleteKnownUser(this.#localStorage, userId);
		await this.#worker.send({ action: 'chain.forget', userId });
	}

	public dispose() {
		this.#worker.dispose();
	}

	async #deletePermit(permitHash: Uint8Array): Promise<void> {
		try {
			await this.#apiClient.deletePermit(toBase64Url(permitHash));
		} catch (e) {
			logger.warn('Failed to delete permit', e);
		}
	}

	async #loadChain(
		userId: string,
		credentialId: Uint8Array,
		prfOutput: Uint8Array,
	) {
		const account = getKnownUser(this.#localStorage, userId);

		const steps = await this.#fetchSteps();

		const chain = await this.#worker.send({
			action: 'chain.load',
			userId,
			credentialId,
			steps,
			prfOutput,
			remembered: account?.headHash ?? undefined,
		});

		return chain;
	}

	async #startSession(
		userId: string,
		credentialId: Uint8Array,
		headHash: Uint8Array,
		trustedPasskeys: TrustedPasskey[],
	) {
		const success = updateKnownUser(
			this.#localStorage,
			userId,
			(knownUser) => ({
				...knownUser,
				headHash,
				passkeys: trustedPasskeys.map(({ credentialId, prfInput }) => ({
					credentialId,
					prfInput,
				})),
			}),
		);
		if (!success) throw new Error('Failed to update known account');

		const session = await this.#worker.send({
			action: 'session.create',
			credentialId,
			userId,
			validForSecs: 60 * 60 * 24,
		});

		const sessionState = new PrivateDataSessionState(
			userId,
			credentialId,
			session.keys,
			session.permit,
			session.permitHash,
		);

		// Offline the session still starts; other devices only encrypt for it
		// once the permit is uploaded, see uploadPendingPermit.
		if (navigator.onLine) {
			try {
				await this.#apiClient.uploadPermit(session.permit);
			} catch (err) {
				if (!(err instanceof PrivateDataNetworkError)) throw err;
				this.#sessionStorage.setItem(PERMIT_UPLOAD_PENDING_KEY, '1');
			}
		} else {
			this.#sessionStorage.setItem(PERMIT_UPLOAD_PENDING_KEY, '1');
		}

		sessionState.write(this.#sessionStorage);
		this.#sessionState = sessionState;
	}

	async #permitsForEncrypt(ownPermit: Uint8Array): Promise<Uint8Array[]> {
		if (!navigator.onLine) return [ownPermit];
		try {
			// Include our own permit explicitly, lib should trim duplicates,
			// and ours might not yet be uploaded.
			return [...await this.#apiClient.getPermits(), ownPermit];
		} catch (err) {
			if (err instanceof PrivateDataNetworkError) return [ownPermit];
			throw err;
		}
	}

	async #fetchSteps(): Promise<Uint8Array[] | undefined> {
		if (!navigator.onLine) return undefined;

		try {
			return await this.#apiClient.getChainSteps();
		} catch (err) {
			if (err instanceof PrivateDataNetworkError) return undefined;
			throw err;
		}
	}

	async #encrypt(
		plaintext: Uint8Array,
		externalAad: Uint8Array,
		permits: Uint8Array[],
	): Promise<Uint8Array> {
		return await this.#worker.send({
			action: 'encrypt',
			plaintext,
			externalAad,
			permits,
		});
	}

	async #restoreWorker(send: SendToWorker<WorkerMessage, WorkerResponse>) {
		const saved = PrivateDataSessionState.fromStorage(this.#sessionStorage);
		if (!saved) return;

		const knownUser = getKnownUser(this.#localStorage, saved.userId);
		if (!knownUser) throw new Error(`No known account for ${saved.userId}`);

		const remembered = knownUser.headHash;
		if (!remembered) throw new Error('No head hash found');

		const steps = await this.#fetchSteps();

		await send({
			action: 'chain.reload',
			steps,
			userId: saved.userId,
			credentialId: saved.credentialId,
			remembered,
		});
		await send({
			action: 'session.restore_keys',
			keys: saved.keys,
			permit: saved.permit,
		});

		this.#sessionState = saved;
	}
}
