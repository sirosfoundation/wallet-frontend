import Worker from './worker?worker';
import { WorkerMessage, WorkerResult } from './types';

/**
 * Fetches the account's chain steps from the backend.
 */
export type GetTrustedPasskeyChainSteps = () => Promise<Uint8Array[]>;

/**
 * Stores a new chain step on the backend.
 */
export type PutTrustedPasskeyChainStep = (step: Uint8Array) => Promise<void>;

export class TrustedPasskeyChainManager {
	#nextId = 0;
	#pending = new Map();
	#worker = new Worker();
	#getSteps: GetTrustedPasskeyChainSteps;
	#putStep: PutTrustedPasskeyChainStep;

	constructor({ getSteps, putStep }: { getSteps: GetTrustedPasskeyChainSteps; putStep: PutTrustedPasskeyChainStep }) {
		this.#getSteps = getSteps;
		this.#putStep = putStep;
		this.#worker.onmessage = (e) => {
			const { id, result, error } = e.data;
			const p = this.#pending.get(id);
			if (!p) return;
			this.#pending.delete(id);
			if (error) p.reject(error);
			else p.resolve(result);
		};
	}

	public async ping() {
		return await this.#messageWorker({ action: 'ping' });
	}

	public async create(
		credentialId: Uint8Array,
		prfInput: Uint8Array,
		prfOutput: Uint8Array,
	) {
		return await this.#messageWorker({
			action: 'create',
			credentialId,
			prfInput,
			prfOutput,
		});
	}

	public async load(
		steps: any,
		credentialId: Uint8Array,
		prfOutput: Uint8Array,
		remembered?: Uint8Array,
	) {
		return await this.#messageWorker({
			action: 'load',
			steps,
			credentialId,
			prfOutput,
			remembered,
		});
	}

	/**
	 * Fetches the steps from the backend and loads the chain.
	 * Resolves to `null` if the account has no chain.
	 */
	public async unlock(credentialId: Uint8Array, prfOutput: Uint8Array) {
		const steps = await this.#getSteps();
		if (steps.length === 0) {
			return null;
		}

		await this.reset();
		return await this.load(steps, credentialId, prfOutput);
	}

	public async steps() {
		return await this.#messageWorker({ action: 'steps' });
	}

	public async status() {
		return await this.#messageWorker({ action: 'status' });
	}

	public async reset() {
		return await this.#messageWorker({ action: 'reset' });
	}

	public async dispose() {
		await this.reset();
		this.#pending.clear();
		this.#worker.terminate();
	}

	#messageWorker<A extends WorkerMessage['action']>(
		message: Extract<WorkerMessage, { action: A }>,
	): Promise<WorkerResult<A>> {
		const id = this.#nextId++;
		return new Promise<WorkerResult<A>>((resolve, reject) => {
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
