import type z from 'zod';
import {
	ChainDataSchema,
	LocalDataSchema,
	PrivateDataStoreError,
	type ChainData,
	type LocalData,
} from './resources';

const DB_NAME = 'PrivateData';
const DB_VERSION = 1;
const LOCAL_STORE = 'local';
const CHAINS_STORE = 'chains';

/**
 * Stores private data on this device. The worker and the main thread share
 * one IndexedDB, so that all records of a user can be changed in a single
 * transaction.
 */
export class PrivateDataLocalStore {
	#db: Promise<IDBDatabase>;

	/**
	 * Starts opening the database right away, so that the store can be
	 * created without waiting; every read and write waits for it instead.
	 */
	constructor(indexedDb: IDBFactory) {
		this.#db = this.#openDatabase(indexedDb);
	}

	public async readLocal(userId: string): Promise<LocalData | null> {
		const record = await this.#read(LOCAL_STORE, userId);
		if (record === undefined) return null;

		return this.#parseRecord(LocalDataSchema, record);
	}

	public async writeLocal(userId: string, data: LocalData): Promise<void> {
		await this.#write([LOCAL_STORE], (transaction) => {
			transaction.objectStore(LOCAL_STORE).put(data, userId);
		});
	}

	public async readChain(userId: string): Promise<ChainData | null> {
		const record = await this.#read(CHAINS_STORE, userId);
		if (record === undefined) return null;

		return this.#parseRecord(ChainDataSchema, record);
	}

	public async writeChain(userId: string, chain: ChainData): Promise<void> {
		await this.#write([CHAINS_STORE], (transaction) => {
			transaction.objectStore(CHAINS_STORE).put(chain, userId);
		});
	}

	public async forgetUser(userId: string): Promise<void> {
		await this.#write([LOCAL_STORE, CHAINS_STORE], (transaction) => {
			transaction.objectStore(LOCAL_STORE).delete(userId);
			transaction.objectStore(CHAINS_STORE).delete(userId);
		});
	}

	public async close(): Promise<void> {
		const db = await this.#db;

		db.close();
	}

	async #openDatabase(indexedDb: IDBFactory): Promise<IDBDatabase> {
		try {
			const request = indexedDb.open(DB_NAME, DB_VERSION);

			request.onupgradeneeded = () => {
				request.result.createObjectStore(LOCAL_STORE);
				request.result.createObjectStore(CHAINS_STORE);
			};

			return await this.#requestDone(request);
		} catch (error) {
			throw new PrivateDataStoreError(
				'open_failed',
				`Could not open ${DB_NAME}`,
				{ cause: error },
			);
		}
	}

	async #read(store: string, key: string): Promise<unknown> {
		const db = await this.#db;

		try {
			const transaction = db.transaction(store);
			const request = transaction.objectStore(store).get(key);

			return await this.#requestDone(request);
		} catch (error) {
			throw new PrivateDataStoreError(
				'read_failed',
				`Could not read from ${store}`,
				{ cause: error },
			);
		}
	}

	#requestDone<T>(request: IDBRequest<T>): Promise<T> {
		return new Promise((resolve, reject) => {
			request.onsuccess = () => resolve(request.result);
			request.onerror = () => reject(request.error);
		});
	}

	#parseRecord<T>(schema: z.ZodType<T>, record: unknown): T {
		const result = schema.safeParse(record);

		if (!result.success) {
			throw new PrivateDataStoreError(
				'invalid_record',
				'A stored record has the wrong shape',
				{ cause: result.error },
			);
		}

		return result.data;
	}

	/**
	 * Runs all writes in one transaction, so that either all of them are saved
	 * or none are.
	 */
	async #write(
		stores: string[],
		write: (transaction: IDBTransaction) => void,
	): Promise<void> {
		const db = await this.#db;

		try {
			const transaction = db.transaction(stores, 'readwrite');
			write(transaction);

			await this.#transactionDone(transaction);
		} catch (error) {
			throw new PrivateDataStoreError(
				'write_failed',
				`Could not write to ${stores.join(', ')}`,
				{ cause: error },
			);
		}
	}

	#transactionDone(transaction: IDBTransaction): Promise<void> {
		return new Promise((resolve, reject) => {
			transaction.oncomplete = () => resolve();
			transaction.onerror = () => reject(transaction.error);
			transaction.onabort = () => reject(transaction.error);
		});
	}
}
