import type { Logger } from '@sirosfoundation/browser-log';
import type {
	ITokenStatusLists,
	ITokenStatusListsSource,
	ITokenStatusListStorage,
	TokenEntity,
	TokenStatusListsConfig,
	TokenStatusListsListener,
	CachedTokenStatusList,
} from './types';
import { StatusList, TokenStatus, TokenStatusListsError } from './resources';
import { decompressStatusListToArray, readTokenStatusFromArray, resolveTokenStatus } from './utils';

export class TokenStatusLists implements ITokenStatusLists {
	readonly #logger: Logger;
	readonly #storage: ITokenStatusListStorage;
	readonly #refreshListOnExpiry: boolean;
	readonly #onError?: (err: any) => void;

	// For now, only the backend source is used.
	// Potentially add more sources later.
	readonly #source: ITokenStatusListsSource;

	readonly #tokens = new Map<number, TokenEntity>();
	#statuses = new Map<number, TokenStatus>();
	readonly #subscribers = new Set<TokenStatusListsListener>();

	#schedule?: ReturnType<typeof setInterval>;
	#inFlight: Promise<void> | null = null;
	#rerun = false;

	readonly #INTERVAL = 1000 * 60 * 5;

	// Backend recommends 1-3 lists per request so it can't link issuers together.
	readonly #LISTS_PER_REQUEST = 1;

	readonly #BACKOFF_MIN = 1000 * 60 * 10;
	readonly #BACKOFF_MAX = 1000 * 60 * 60;

	// Lists that came back undetermined, by URI.
	readonly #backoff = new Map<string, { until: number; delay: number }>();
	#debounce?: ReturnType<typeof setTimeout>;
	#disposed = false;

	constructor(
		{
			logger,
			storage,
			refreshListOnExpiry,
			onError,
		}: TokenStatusListsConfig,
		source: ITokenStatusListsSource,
	) {
		this.#logger = logger;
		this.#storage = storage;
		this.#refreshListOnExpiry = refreshListOnExpiry;
		this.#onError = onError;
		this.#source = source;
	}

	public dispose(): void {
		this.#disposed = true;
		this.#subscribers.clear();
		this.#source.dispose?.();
		clearInterval(this.#schedule);
		clearTimeout(this.#debounce);
	}

	public addTokens(tokens: Map<number, TokenEntity>): void {
		for (const [id, ref] of tokens) this.#tokens.set(id, ref);

		this.#queueRestart();
	}

	public removeTokens(ids: number[]): void {
		for (const id of ids) this.#tokens.delete(id);

		this.#queueRestart();
	}

	public setTokens(tokens: Map<number, TokenEntity>): void {
		const unchanged =
			tokens.size === this.#tokens.size &&
			[...tokens].every(([id, token]) => {
				const old = this.#tokens.get(id);
				return (
					old?.uri === token.uri &&
					old.idx === token.idx &&
					old.iat === token.iat
				);
			});
		if (unchanged) return;

		this.#tokens.clear();
		for (const [id, ref] of tokens) this.#tokens.set(id, ref);

		this.#queueRestart();
	}

	public subscribe(listener: TokenStatusListsListener): () => void {
		this.#subscribers.add(listener);

		return () => this.#subscribers.delete(listener);
	}

	public getStatuses(): ReadonlyMap<number, TokenStatus> {
		return this.#statuses;
	}

	public async settled(): Promise<void> {
		try {
			await this.#inFlight;
		} catch {
			// Already reported through onError.
		}
	}

	#queueRestart() {
		clearTimeout(this.#debounce);
		this.#debounce = setTimeout(() => this.#restartSchedule(), 100);
	}

	#restartSchedule() {
		clearInterval(this.#schedule);
		void this.#runCheck();
		this.#schedule = setInterval(() => this.#runCheck(), this.#INTERVAL);
	}

	async #runCheck() {
		if (this.#disposed) return;

		// Tokens changed mid-check, so run again afterwards instead of skipping.
		if (this.#inFlight) {
			this.#rerun = true;
			return;
		}

		try {
			this.#inFlight = this.#check();
			await this.#inFlight;
		} catch (err) {
			this.#onError?.(err);
		} finally {
			this.#inFlight = null;
			if (this.#rerun) {
				this.#rerun = false;
				void this.#runCheck();
			}
		}
	}

	async #check(): Promise<void> {
		const lists = new Map((await this.#storage.getAll()).map((l) => [l.uri, l]));
		await this.#dropUnusedLists(lists);
		const toFetch = this.#findListsToFetch(lists);
		const res = await this.#fetchLists(toFetch);
		await this.#handleFetchedLists(res, lists);
		const current = this.#readStatuses(lists);
		this.#handleChangedStatuses(current);
	}

	/**
	 * Drop lists no token uses anymore from storage.
	 */
	async #dropUnusedLists(storedLists: Map<string, CachedTokenStatusList>) {
		const used = new Set(Array.from(this.#tokens.values(), ({ uri }) => uri));

		await Promise.all(
			[...storedLists.keys()]
				.filter((uri) => !used.has(uri))
				.map((uri) => {
					storedLists.delete(uri);
					return this.#storage.delete(uri);
				}),
		);
	}

	/**
	 * Pick lists that are missing, or past their expiry time when
	 * refreshListOnExpiry is enabled. Lists backing off are skipped.
	 */
	#findListsToFetch(storedLists: Map<string, CachedTokenStatusList>): { uri: string; etag?: string }[] {
		const cached = new Set(storedLists.keys());
		const wanted = new Set(Array.from(this.#tokens.values(), ({ uri }) => uri));
		const now = Date.now();
		const ready = ({ uri }: { uri: string }) =>
			(this.#backoff.get(uri)?.until ?? 0) <= now;

		const missing = [...wanted]
			.filter((uri) => !cached.has(uri))
			.map((uri) => ({ uri }))
			.filter(ready);

		if (!this.#refreshListOnExpiry) return missing;

		const expired = Array.from(storedLists.values())
			.filter((l) => l.expiresAt < now)
			.map(({ uri, etag }) => ({ uri, etag }))
			.filter(ready);

		return [...missing, ...expired];
	}

	/**
	 * Fetch lists from the source in small batches, sending stored etags.
	 * A failing batch is reported and skipped so the others still update.
	 * Stops when the source becomes unavailable.
	 */
	async #fetchLists(
		toFetch: { uri: string; etag?: string }[],
	): Promise<StatusList[]> {
		const results: StatusList[] = [];

		for (let i = 0; i < toFetch.length; i += this.#LISTS_PER_REQUEST) {
			if (!this.#source.isAvailable()) break;

			results.push(
				...(await this.#fetchBatch(
					toFetch.slice(i, i + this.#LISTS_PER_REQUEST),
				)),
			);
		}

		return results;
	}

	/**
	 * One batch. A failure is reported and swallowed so the remaining batches
	 * still run; permanently bad lists are backed off first.
	 */
	async #fetchBatch(batch: { uri: string; etag?: string }[]): Promise<StatusList[]> {
		try {
			return await this.#source.fetchLists(batch);
		} catch (err) {
			const permanent =
				err instanceof TokenStatusListsError &&
				['rejected', 'malformed', 'untrusted'].includes(err.kind);

			if (permanent) {
				for (const { uri } of batch) this.#backOff(uri);
			}

			this.#onError?.(err);
			return [];
		}
	}

	/**
	 * Store fetched lists:
	 * - verified: decompress and store
	 * - not_modified: keep the bytes, update expiresAt
	 * - undetermined: keep the old list, back off before asking again
	 */
	async #handleFetchedLists(res: StatusList[], storedLists: Map<string, CachedTokenStatusList>) {
		await Promise.all(res.map(async (list) => {
			try {
				switch (list.state) {
					case 'verified': {
						this.#logger.debug('verified', list.uri);
						const decompressed = await decompressStatusListToArray(list.lst);
						const entry = {
							uri: list.uri,
							bits: list.bits,
							etag: list.etag,
							iat: list.iat,
							exp: list.exp,
							expiresAt: list.expiresAt * 1000,
							statuses: decompressed,
						};
						await this.#storage.set(list.uri, entry);
						storedLists.set(list.uri, entry);
						this.#backoff.delete(list.uri);
						break;
					}
					case 'not_modified': {
						const existing = storedLists.get(list.uri);
						if (existing) {
							this.#logger.debug('not modified', list.uri);
							existing.expiresAt = list.expiresAt * 1000;
							await this.#storage.set(existing.uri, existing);
						}
						this.#backoff.delete(list.uri);
						break;
					}
					case 'undetermined': {
						this.#logger.debug('undetermined', list.uri);
						this.#backOff(list.uri);
						break;
					}
				}
			} catch (err) {
				this.#onError?.(err);
			}
		}));
	}

	/**
	 * Work out each token's status from its cached list. Tokens whose list is
	 * missing are skipped, so they keep their last known status.
	 */
	#readStatuses(storedLists: Map<string, CachedTokenStatusList>): Map<number, TokenStatus> {
		const current = new Map<number, TokenStatus>();

		for (const [id, token] of this.#tokens) {
			const list = storedLists.get(token.uri);
			if (!list) continue;

			// A list signed before the token was issued says nothing about it.
			if (token.iat !== undefined && list.iat < token.iat) {
				current.set(id, TokenStatus.PENDING);
				continue;
			}

			if (list.exp && Date.now() > (list.exp * 1000)) {
				current.set(id, TokenStatus.UNKNOWN);
				continue;
			}

			try {
				const status = readTokenStatusFromArray(list.statuses, list.bits, token.idx);
				current.set(id, resolveTokenStatus(status));
			} catch (err) {
				if (!(err instanceof TokenStatusListsError)) throw err;
				this.#onError?.(err);
				current.set(id, TokenStatus.REJECTED);
			}
		}

		return current;
	}

	/**
	 * Compare with the previous statuses, save them in memory, and notify
	 * subscribers of what changed. Removed tokens are reported as undefined.
	 */
	#handleChangedStatuses(current: Map<number, TokenStatus>) {
		const changes = new Map<number, TokenStatus | undefined>();
		const next = new Map(this.#statuses);

		for (const [id, status] of current) {
			if (next.get(id) === status) continue;
			next.set(id, status);
			changes.set(id, status);
		}

		for (const id of next.keys()) {
			if (this.#tokens.has(id)) continue;
			next.delete(id);
			changes.set(id, undefined);
		}

		if (!changes.size) return;

		// Replaced, never mutated
		this.#statuses = next;
		this.#notifySubscribers(changes);
	}

	#backOff(uri: string) {
		const prev = this.#backoff.get(uri)?.delay;
		const delay = prev
			? Math.min(prev * 2, this.#BACKOFF_MAX)
			: this.#BACKOFF_MIN;

		this.#backoff.set(uri, { until: Date.now() + delay, delay });
	}

	#notifySubscribers(changes: Map<number, TokenStatus | undefined>) {
		for (const sub of this.#subscribers) sub(changes);
	}
}
