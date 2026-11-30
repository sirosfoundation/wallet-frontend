import {
	WorkerMessage,
	WorkerResponse,
	ActivateCreated,
} from './types';
import { PrivateDataSessionState } from './PrivateDataSessionState';
import Worker from './worker?worker';
import {
	fromBase64Url,
	SendToWorker,
	toBase64Url,
	toHex,
	WorkerClient,
} from '../utils';
import { headHashKey, userPasskeysKey } from './resources';
import { PrivateDataApiClient } from './PrivateDataApiClient';
import { logger } from '@/logger';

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
			isFatal: (e) => e.code === 'wasm_panic' || e.code === 'wasm_init_failed',
			restore: this.#restoreWorker.bind(this),
		});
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
			await this.#startSession(userId, credentialId, chain.headHash);
		};

		return { firstStep: chain.firstStep, activate };
	}

	public async unlock(
		userId: string,
		credentialId: Uint8Array,
		prfOutput: Uint8Array,
	) {
		await this.#worker.send({ action: 'reset' });

		const steps = await this.#apiClient.getChainSteps();

		const chain = await this.#worker.send({
			action: 'chain.load',
			credentialId,
			steps,
			prfOutput,
			remembered: this.#readHeadHash(userId),
		});

		await this.#startSession(userId, credentialId, chain.headHash);
	}

	public async resume() {
		await this.#restoreWorker(this.#worker.send.bind(this.#worker));
	}

	public async lock() {
		const permitHash = this.#sessionState?.permitHash; // hash this
		try {
			await this.#worker.send({ action: 'reset' });
		} finally {
			this.#sessionState = null;
			PrivateDataSessionState.clear(this.#sessionStorage);
		}

		if (permitHash) {
			try {
				await this.#apiClient.deletePermit(toHex(permitHash));
			} catch (e) {
				logger.warn('Failed to delete permit', e);
			}
		}
	}

	public async read(container) {}
	public async write(container) {}
	public async addPasskey() {}
	public async removePasskey() {}

	public async passkeysForPrompt() {}

	// /**
	//  * Create a trusted passkey chain.
	//  *
	//  * @param credentialId the ID of the credential
	//  * @param prfInput input for PRF
	//  * @param prfOutput output of PRF
	//  * @returns
	//  */
	// public async createTrustedPasskeyChain(
	// 	credentialId: Uint8Array,
	// 	prfInput: Uint8Array,
	// 	prfOutput: Uint8Array,
	// ) {
	// 	const result = await this.#worker.send({
	// 		action: 'chain.create',
	// 		credentialId,
	// 		prfInput,
	// 		prfOutput,
	// 	});

	// 	this.#writeHeadHash(this.#userId,result.headHash);

	// 	return result;
	// }

	// /**
	//  * Load a trusted passkey chain.
	//  *
	//  * @param credentialId the ID of the credential
	//  * @param prfOutput output of PRF
	//  * @param steps the chain steps ??
	//  * @param remembered ??
	//  * @returns
	//  */
	// public async loadTrustedPasskeyChain(
	// 	credentialId: Uint8Array,
	// 	prfOutput: Uint8Array,
	// 	steps: any,
	// 	remembered: Uint8Array,
	// ) {
	// 	const result = await this.#worker.send({
	// 		action: 'chain.load',
	// 		credentialId,
	// 		prfOutput,
	// 		steps,
	// 		remembered,
	// 	});

	// 	this.#writeHeadHash(this.#userId, result.headHash);

	// 	return result;
	// }

	// /**
	//  * Reload a trusted passkey chain.
	//  *
	//  * @param credentialId the ID of the credential
	//  * @param steps the chain steps ??
	//  * @param remembered ??
	//  * @returns
	//  */
	// public async reloadTrustedPasskeyChain(
	// 	credentialId: Uint8Array,
	// 	steps: any,
	// 	remembered: Uint8Array,
	// ) {
	// 	const result = await this.#worker.send({
	// 		action: 'chain.reload',
	// 		credentialId,
	// 		steps,
	// 		remembered,
	// 	});

	// 	this.#writeHeadHash(this.#userId, result.headHash);

	// 	return result;
	// }

	// /**
	//  * Get unverified passkeys from the chain.
	//  *
	//  * @param steps the chain steps ??
	//  * @returns
	//  */
	// public async getUnverifiedPasskeys(steps: any) {
	// 	const result = await this.#worker.send({
	// 		action: 'chain.unverified_passkeys',
	// 		steps,
	// 	});

	// 	return result;
	// }

	// /**
	//  * Create a new session. Keys and Permits.
	//  * @param validForSecs how long the session permit should be valid for.
	//  */
	// public async createSession(validForSecs: number) {
	// 	const result = await this.#worker.send({
	// 		action: 'session.create',
	// 		validForSecs,
	// 	});

	// 	return result;
	// }

	// /**
	//  * Restore session keys.
	//  * @param keys SessionKeys CBOR bytes
	//  * @param permit SessionPermit CBOR bytes
	//  */
	// public async restoreSessionKeys(keys: Uint8Array, permit: Uint8Array) {
	// 	const result = await this.#worker.send({
	// 		action: 'session.restore_keys',
	// 		keys,
	// 		permit,
	// 	});

	// 	return result;
	// }

	// /**
	//  * Wrap a key for each session permit and passkey in the chain.
	//  *
	//  * @param permits session permits
	//  * @param contentKey key to wrap
	//  */
	// public async wrapKey(permits: Uint8Array[], contentKey: Uint8Array) {
	// 	const result = await this.#worker.send({
	// 		action: 'wrap_key',
	// 		permits,
	// 		contentKey,
	// 	});

	// 	return result;
	// }

	// /**
	//  * Unwrap a key with the available session permits or chain keys.
	//  *
	//  * @param ephemeralPublicKey ephemeral key used for wrapping
	//  * @param wrappedKey the wrapped key
	//  */
	// public async unwrapKey(wrappedKeys: WrappedKeys) {
	// 	const result = await this.#worker.send({
	// 		action: 'unwrap_key',
	// 		wrappedKeys,
	// 	});

	// 	return result;
	// }

	// /**
	//  * Sign data with the current session keys.
	//  *
	//  * @param data data to sign
	//  */
	// public async signData(data: Uint8Array) {
	// 	const result = await this.#worker.send({ action: 'sign_data', data });

	// 	return result;
	// }
	// /**
	//  * Verify signed data.
	//  *
	//  * @param permit session permit
	//  * @param stepHash step hash
	//  * @param signature signature
	//  * @param data signed data
	//  */
	// public async verifyData(
	// 	permit: Uint8Array,
	// 	stepHash: Uint8Array,
	// 	signature: Uint8Array,
	// 	data: Uint8Array,
	// ) {
	// 	const result = await this.#worker.send({
	// 		action: 'verify_data',
	// 		permit,
	// 		stepHash,
	// 		data,
	// 		signature,
	// 	});

	// 	return result;
	// }

	async #startSession(
		userId: string,
		credentialId: Uint8Array,
		headHash: Uint8Array,
	) {
		const session = await this.#worker.send({
			action: 'session.create',
			credentialId,
			validForSecs: 60 * 60 * 24,
		});

		const sessionState = new PrivateDataSessionState(
			userId,
			credentialId,
			session.keys,
			session.permit,
			session.permitHash,
		);

		await this.#apiClient.uploadPermit(session.permit);

		this.#writeHeadHash(userId, headHash);
		sessionState.write(this.#sessionStorage);
		this.#sessionState = sessionState;
	}

	async #restoreWorker(send: SendToWorker<WorkerMessage, WorkerResponse>) {
		const saved = PrivateDataSessionState.fromStorage(this.#sessionStorage);
		if (!saved) return;

		const remembered = this.#readHeadHash(saved.userId);
		if (!remembered) throw new Error('No head hash found');

		const steps = await this.#apiClient.getChainSteps();

		await send({
			action: 'chain.reload',
			steps,
			credentialId: saved.credentialId,
			remembered,
		});
		await send({
			action: 'session.restore_keys',
			keys: saved.keys,
			permit: saved.permit,
		});
	}

	#readUserPasskeys(userId: string): Uint8Array | undefined {
		const value = this.#localStorage.getItem(userPasskeysKey(userId));
		return value === null ? undefined : fromBase64Url(value);
	}

	#writeUserPasskeys(userId: string, keys: Uint8Array) {
		this.#localStorage.setItem(userPasskeysKey(userId), toBase64Url(keys));
	}

	#readHeadHash(userId: string): Uint8Array | undefined {
		const value = this.#localStorage.getItem(headHashKey(userId));
		return value === null ? undefined : fromBase64Url(value);
	}

	#writeHeadHash(userId: string, headHash: Uint8Array): void {
		this.#localStorage.setItem(
			headHashKey(userId),
			toBase64Url(headHash),
		);
	}
}
