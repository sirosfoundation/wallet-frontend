import { logger } from '@/logger';

/**
 * A message sent to a worker. Each message type has a unique `action`.
 */
export type WorkerClientMessage = { action: string };

/**
 * Maps a message `action` to its result. The `id` and `error` envelope is
 * handled by {@link WorkerClient}, so it doesn't belong here.
 */
export type WorkerClientResponse = { action: string; result: unknown };

/**
 * Creates a fresh worker. Called again after every restart.
 */
export type CreateWorker = () => Worker;

/**
 * Puts state back into a fresh worker after a crash. Must use `send`:
 * {@link WorkerClient.send} waits for the restore to finish, so calling it
 * here would never resolve.
 */
export type RestoreWorker<
	M extends WorkerClientMessage,
	R extends WorkerClientResponse,
> = (send: SendToWorker<M, R>) => Promise<void>;

/**
 * Sends a message straight to the worker, without waiting for a restore.
 */
export type SendToWorker<
	M extends WorkerClientMessage,
	R extends WorkerClientResponse,
> = <A extends M['action']>(
	message: MessageOf<M, A>,
) => Promise<ResultOf<R, A>>;

/**
 * The message type for an action.
 */
export type MessageOf<
	M extends WorkerClientMessage,
	A extends M['action'],
> = Extract<M, { action: A }>;

/**
 * The result type for an action.
 */
export type ResultOf<
	R extends WorkerClientResponse,
	A extends string,
> = Extract<R, { action: A }>['result'];

/**
 * Whether an error means the worker can't be trusted any more.
 */
export type IsFatalError = (error: WorkerClientError) => boolean;

/**
 * What the worker posts back for each message.
 */
type WorkerClientEnvelope = {
	id: number;
	result?: unknown;
	error?: { code: string; message: string };
};

/**
 * An error from the worker, with the `code` it was sent with. Codes this file
 * adds itself: `timeout`, `worker_error`, `restore_failed`, `disposed`.
 */
export class WorkerClientError extends Error {
	readonly code: string;

	constructor(code: string, message: string) {
		super(message);
		this.name = 'WorkerClientError';
		this.code = code;
	}
}

/**
 * Request/response calls to a worker: matches each reply to its call and
 * times calls out.
 *
 * A fatal error closes the client for good, unless `restore` is given: then
 * the worker is replaced and restored, and calls wait until that's done. If
 * the restore fails, or the worker fails again during it, the client closes.
 * Restoring exists because the wasm libraries we run in workers can still
 * panic, and a panic must not lock the user out.
 */
export class WorkerClient<
	M extends WorkerClientMessage,
	R extends WorkerClientResponse,
> {
	#createWorker: CreateWorker;
	#timeoutMs: number;
	#isFatal: IsFatalError;
	#restore: RestoreWorker<M, R> | null;
	#worker: Worker;
	#nextId = 0;
	#pending = new Map<
		number,
		{ resolve: (value: unknown) => void; reject: (error: unknown) => void }
	>();
	#ready: Promise<void> = Promise.resolve();
	#restoring = false;
	#closed: WorkerClientError | null = null;

	constructor({
		createWorker,
		timeoutMs,
		isFatal,
		restore,
	}: {
		createWorker: CreateWorker;
		timeoutMs: number;
		isFatal: IsFatalError;
		restore?: RestoreWorker<M, R>;
	}) {
		this.#createWorker = createWorker;
		this.#timeoutMs = timeoutMs;
		this.#isFatal = isFatal;
		this.#restore = restore ?? null;
		this.#worker = this.#spawn();
	}

	/**
	 * Sends a message, waiting first for any restore in progress.
	 */
	async send<A extends M['action']>(
		message: MessageOf<M, A>,
	): Promise<ResultOf<R, A>> {
		// A restore can start while this call waits for the previous one.
		do {
			await this.#ready;
		} while (this.#restoring);

		return await this.#post(message);
	}

	/**
	 * Terminates the worker. Every call fails from then on.
	 */
	dispose(): void {
		if (this.#closed) {
			return;
		}

		this.#closed = new WorkerClientError('disposed', 'Worker disposed');
		this.#stop(this.#closed);
	}

	#spawn(): Worker {
		const worker = this.#createWorker();

		// A replaced worker's replies can still be queued, so only the current
		// worker is listened to.
		worker.onmessage = (event: MessageEvent<WorkerClientEnvelope>) => {
			if (worker === this.#worker) {
				this.#onMessage(event.data);
			}
		};
		worker.onerror = (event) => {
			if (worker === this.#worker) {
				this.#onFatal(new WorkerClientError('worker_error', event.message));
			}
		};

		return worker;
	}

	async #post<A extends M['action']>(
		message: MessageOf<M, A>,
	): Promise<ResultOf<R, A>> {
		if (this.#closed) {
			throw this.#closed;
		}

		const id = this.#nextId++;

		return await new Promise<ResultOf<R, A>>((resolve, reject) => {
			// A worker that stops answering can't be trusted, so this is fatal.
			const timer = setTimeout(() => {
				this.#onFatal(
					new WorkerClientError('timeout', `Worker '${message.action}' timed out`),
				);
			}, this.#timeoutMs);

			this.#pending.set(id, {
				resolve: (value) => {
					clearTimeout(timer);
					resolve(value as ResultOf<R, A>);
				},
				reject: (error) => {
					clearTimeout(timer);
					reject(error);
				},
			});

			this.#worker.postMessage({ id, ...message });
		});
	}

	#onMessage({ id, result, error }: WorkerClientEnvelope): void {
		const pending = this.#pending.get(id);
		this.#pending.delete(id);

		if (!error) {
			pending?.resolve(result);
			return;
		}

		const workerError = new WorkerClientError(error.code, error.message);

		if (this.#isFatal(workerError)) {
			this.#onFatal(workerError);
			return;
		}

		pending?.reject(workerError);
	}

	#onFatal(error: WorkerClientError): void {
		if (this.#closed) {
			return;
		}

		logger.error('WorkerClient: worker failed', error);
		this.#stop(error);

		if (!this.#restore || this.#restoring) {
			// Failing again while restoring closes the client rather than loop.
			this.#closed = error;
			return;
		}

		this.#worker = this.#spawn();
		this.#restoring = true;
		this.#ready = this.#runRestore(this.#restore);
	}

	async #runRestore(restore: RestoreWorker<M, R>): Promise<void> {
		try {
			await restore((message) => this.#post(message));
			logger.info('WorkerClient: worker restored');
		} catch (err) {
			logger.error('WorkerClient: restore failed', err);
			this.#closed ??=
				err instanceof WorkerClientError
					? err
					: new WorkerClientError('restore_failed', String(err));
			this.#stop(this.#closed);
		} finally {
			this.#restoring = false;
		}
	}

	#stop(error: WorkerClientError): void {
		this.#pending.forEach(({ reject }) => reject(error));
		this.#pending.clear();
		this.#worker.terminate();
	}
}
