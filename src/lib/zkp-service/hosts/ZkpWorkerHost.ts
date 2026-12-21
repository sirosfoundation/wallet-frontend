/**
 * The worker host: the presenter in a Web Worker.
 *
 * The browser's host. Proving is seconds of arithmetic over hundreds of
 * megabytes, and on the main thread that is a frozen UI; here it is a promise.
 *
 * The chain crosses the boundary twice because the device key does not cross at
 * all: `begin` answers the bytes to sign, the key's owner signs on the main
 * thread, and `finish` carries the signature back.
 */

import type {
	BeginResult,
	FinishResult,
	StatelessExport,
	ZkpWorkerMessage,
	ZkpWorkerRequest,
	ZkpWorkerResponse,
} from '../workerProtocol';
import type {
	CircuitLoader,
	DeviceSigner,
	ZkpArtifactSource,
	ZkpHost,
	ZkpPresentationRequest,
	ZkpPresentationResult,
} from '../types';

/** Creates the worker. Injected in tests, so none is spawned. */
export type WorkerFactory = () => Worker;

export interface ZkpWorkerHostOptions {
	/** Where the `wasm-pack --target web` module is served. */
	moduleUrl: string;
	loadCircuit?: CircuitLoader;
	/** The worker to drive. */
	createWorker: WorkerFactory;
	/**
	 * How long one step may take. Proving is slow by nature, so this is a
	 * stuck-worker guard and not a performance budget.
	 */
	timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 120_000;

export class ZkpWorkerHost implements ZkpHost {
	readonly name = 'worker';

	readonly #moduleUrl: string;
	readonly #createWorker: WorkerFactory;
	readonly #timeoutMs: number;
	readonly #loadCircuit?: CircuitLoader;
	#disposed = false;

	#worker?: Worker;
	#nextId = 0;
	#pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>();

	constructor(options: ZkpWorkerHostOptions) {
		this.#moduleUrl = options.moduleUrl;
		this.#loadCircuit = options.loadCircuit;
		this.#createWorker = options.createWorker;
		this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	}

	async load(source: ZkpArtifactSource): Promise<string[]> {
		return (await this.#send({ type: 'load', moduleUrl: this.#moduleUrl, source })) as string[];
	}

	async systems(): Promise<string[]> {
		if (!this.#worker) return [];
		return (await this.#send({ type: 'systems' })) as string[];
	}

	async present(
		request: ZkpPresentationRequest,
		sign: DeviceSigner,
	): Promise<ZkpPresentationResult> {
		const begun = (await this.#send({
			type: 'begin',
			moduleUrl: this.#moduleUrl,
			request,
			external: !!this.#loadCircuit,
		})) as BeginResult;

		let signature: Uint8Array;
		try {
			if (begun.circuit) {
				const bytes = await this.#loadCircuit(begun.circuit);
				await this.#send({ type: 'supply', session: begun.session, bytes });
			}
			if (this.#disposed) throw new Error('The ZKP worker was disposed of');
			signature = await sign(begun.dataToSign);
		} catch (error) {
			if (!this.#disposed) await this.#send({ type: 'cancel', session: begun.session });
			throw error;
		}

		const finished = (await this.#send({
			type: 'finish',
			session: begun.session,
			signature,
		})) as FinishResult;

		return {
			presentation: finished.presentation,
			...(finished.pseudonym ? { pseudonym: finished.pseudonym } : {}),
		};
	}

	async call<T>(fn: StatelessExport, args: unknown[]): Promise<T> {
		return (await this.#send({ type: 'call', moduleUrl: this.#moduleUrl, fn, args })) as T;
	}

	dispose(): void {
		this.#disposed = true;
		this.#failAllPending('the ZKP worker was disposed of');
		this.#worker?.terminate();
		this.#worker = undefined;
	}

	#workerOnce(): Worker {
		if (this.#disposed) throw new Error('The ZKP worker was disposed of');
		if (this.#worker) return this.#worker;

		const worker = this.#createWorker();
		worker.onmessage = ({ data }: MessageEvent<ZkpWorkerResponse>) => {
			const pending = this.#pending.get(data.id);
			if (!pending) return;
			this.#pending.delete(data.id);
			if ('error' in data) {
				pending.reject(typeof data.error === 'string' ? new Error(data.error) : data.error);
			} else {
				pending.resolve(data.result);
			}
		};
		// A worker that died takes every request in flight with it; leaving them
		// pending would hang the presentation instead of refusing it.
		worker.onerror = (event) => {
			this.#failAllPending(event.message ?? 'the ZKP worker failed');
			this.dispose();
		};

		this.#worker = worker;
		return worker;
	}

	#send(message: ZkpWorkerRequest): Promise<unknown> {
		const worker = this.#workerOnce();
		const id = this.#nextId++;

		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.#pending.delete(id);
				reject(new Error(`the ZKP worker did not answer ${message.type} in time`));
				this.dispose();
			}, this.#timeoutMs);

			this.#pending.set(id, {
				resolve: (value) => {
					clearTimeout(timer);
					resolve(value);
				},
				reject: (error) => {
					clearTimeout(timer);
					reject(error);
				},
			});

			worker.postMessage({ ...message, id } as ZkpWorkerMessage);
		});
	}

	#failAllPending(reason: string): void {
		for (const pending of this.#pending.values()) pending.reject(new Error(reason));
		this.#pending.clear();
	}
}
