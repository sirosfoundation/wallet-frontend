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

	#worker?: Worker;
	#nextId = 0;
	#pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>();

	constructor(options: ZkpWorkerHostOptions) {
		this.#moduleUrl = options.moduleUrl;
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
		})) as BeginResult;

		const signature = await sign(begun.dataToSign);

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
		this.#failAllPending('the ZKP worker was disposed of');
		this.#worker?.terminate();
		this.#worker = undefined;
	}

	#workerOnce(): Worker {
		if (this.#worker) return this.#worker;

		const worker = this.#createWorker();
		worker.onmessage = ({ data }: MessageEvent<ZkpWorkerResponse>) => {
			const pending = this.#pending.get(data.id);
			if (!pending) return;
			this.#pending.delete(data.id);
			'error' in data ? pending.reject(new Error(data.error)) : pending.resolve(data.result);
		};
		// A worker that died takes every request in flight with it; leaving them
		// pending would hang the presentation instead of refusing it.
		worker.onerror = (event) =>
			this.#failAllPending(event.message ?? 'the ZKP worker failed');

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
