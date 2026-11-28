import { logger } from '@/logger';
import { WorkerError } from './resources';
import {
	WorkerMessage,
	WorkerResultOf,
	WorkerMessageOf,
	WrappedKeys,
} from './types';
import Worker from './worker?worker';

export class PrivateDataManager {
	#nextId: number = 0;
	#pending = new Map();
	#worker: Worker;

	constructor() {
		this.#newWorker();
	}

	#newWorker() {
		this.#worker = new Worker();
		this.#worker.onerror = (e) =>
			this.#restartWorker(new WorkerError('unknown', e.message));
		this.#worker.onmessage = this.#workerOnMessage.bind(this);
	}

	#workerOnMessage(event) {
		const { id, result, error } = event.data;

		if (error) {
			const workerError = new WorkerError(error.code, error.message);
			if (
				workerError.code === 'wasm_panic' ||
				workerError.code === 'wasm_init_failed'
			) {
				this.#restartWorker(error);
				return;
			}
		}

		const pending = this.#pending.get(id);
		if (!pending) return;

		this.#pending.delete(id);

		if (error) {
			pending.reject(new WorkerError(error.code, error.message));
			return;
		}

		pending.resolve(result);
	}

	#restartWorker(error: WorkerError) {
		logger.error('PrivateDataManager: worker poisoned, restarting');
		this.#pending.forEach(({ reject }) => reject(error));
		this.#pending.clear();
		this.#worker.terminate();
		this.#newWorker();

		// Emit crash event?
	}

	/**
	 * Ping the worker to check if it's alive.
	 */
	public async ping() {
		return await this.#messageWorker({ action: 'ping' });
	}

	/**
	 * Create a trusted passkey chain.
	 *
	 * @param credentialId the ID of the credential
	 * @param prfInput input for PRF
	 * @param prfOutput output of PRF
	 * @returns
	 */
	public async createTrustedPasskeyChain(
		credentialId: Uint8Array,
		prfInput: Uint8Array,
		prfOutput: Uint8Array,
	) {
		return await this.#messageWorker({
			action: 'chain.create',
			credentialId,
			prfInput,
			prfOutput,
		});
	}

	/**
	 * Load a trusted passkey chain.
	 *
	 * @param credentialId the ID of the credential
	 * @param prfOutput output of PRF
	 * @param steps the chain steps ??
	 * @param remembered ??
	 * @returns
	 */
	public async loadTrustedPasskeyChain(
		credentialId: Uint8Array,
		prfOutput: Uint8Array,
		steps: any,
		remembered: Uint8Array,
	) {
		return await this.#messageWorker({
			action: 'chain.load',
			credentialId,
			prfOutput,
			steps,
			remembered,
		});
	}

	/**
	 * Reload a trusted passkey chain.
	 *
	 * @param credentialId the ID of the credential
	 * @param steps the chain steps ??
	 * @param remembered ??
	 * @returns
	 */
	public async reloadTrustedPasskeyChain(
		credentialId: Uint8Array,
		steps: any,
		remembered: Uint8Array,
	) {
		return await this.#messageWorker({
			action: 'chain.reload',
			credentialId,
			steps,
			remembered,
		});
	}

	/**
	 * Get unverified passkeys from the chain.
	 *
	 * @param steps the chain steps ??
	 * @returns
	 */
	public async getUnverifiedPasskeys(steps: any) {
		return await this.#messageWorker({
			action: 'chain.unverified_passkeys',
			steps,
		});
	}

	/**
	 * Create a new session. Keys and Permits.
	 * @param validForSecs how long the session permit should be valid for.
	 */
	public async createSession(validForSecs: number) {
		return await this.#messageWorker({
			action: 'session.create',
			validForSecs,
		});
	}

	/**
	 * Restore session keys.
	 * @param keys SessionKeys CBOR bytes
	 * @param permit SessionPermit CBOR bytes
	 */
	public async restoreSessionKeys(keys: Uint8Array, permit: Uint8Array) {
		return await this.#messageWorker({
			action: 'session.restore_keys',
			keys,
			permit,
		});
	}

	/**
	 * Wrap a key for each session permit and passkey in the chain.
	 *
	 * @param permits session permits
	 * @param contentKey key to wrap
	 */
	public async wrapKey(permits: Uint8Array[], contentKey: Uint8Array) {
		return await this.#messageWorker({
			action: 'wrap_key',
			permits,
			contentKey,
		});
	}

	/**
	 * Unwrap a key with the available session permits or chain keys.
	 *
	 * @param ephemeralPublicKey ephemeral key used for wrapping
	 * @param wrappedKey the wrapped key
	 */
	public async unwrapKey(wrappedKeys: WrappedKeys) {
		return await this.#messageWorker({ action: 'unwrap_key', wrappedKeys });
	}

	/**
	 * Sign data with the current session keys.
	 *
	 * @param data data to sign
	 */
	public async signData(data: Uint8Array) {
		return await this.#messageWorker({ action: 'sign_data', data });
	}
	/**
	 * Verify signed data.
	 *
	 * @param permit session permit
	 * @param stepHash step hash
	 * @param signature signature
	 * @param data signed data
	 */
	public async verifyData(
		permit: Uint8Array,
		stepHash: Uint8Array,
		signature: Uint8Array,
		data: Uint8Array,
	) {
		return await this.#messageWorker({
			action: 'verify_data',
			permit,
			stepHash,
			data,
			signature,
		});
	}

	#messageWorker<A extends WorkerMessage['action']>(
		message: WorkerMessageOf<A>,
	): Promise<WorkerResultOf<A>> {
		const id = this.#nextId++;

		return new Promise<WorkerResultOf<A>>((resolve, reject) => {
			const resolveUnknown = resolve as (v: unknown) => void;

			const timer = setTimeout(() => {
				if (this.#pending.delete(id)) {
					reject(new Error('Timeout'));
				}
			}, 1000 * 5);

			this.#pending.set(id, {
				resolve: (v: unknown) => {
					clearTimeout(timer);
					resolveUnknown(v);
				},
				reject: (e: unknown) => {
					clearTimeout(timer);
					reject(e);
				},
			});
			this.#worker.postMessage({ id, ...message });
		});
	}
}
