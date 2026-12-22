import type { ExtendedVcEntity } from '@/context/CredentialsContext';
import type { OID4VCIRefreshEntry } from '@/services/extensions/oid4vci-refresh';
import { reissueBlocker, reissueDueAt } from './rules';
import {
	OpenIdReissue,
	OpenIdReissuerOptions,
	OpenIdGetRefreshEntry,
	WithLock,
	OpenIdSnapshot,
} from './types';
import { ReissueNotice } from './resources';
import { sameNotices } from './utils';
import { logger } from '@/logger';

const RETRY_MIN_DELAY_MS = 60 * 1000;
const RETRY_MAX_DELAY_MS = 60 * 60 * 1000;
const LOCK_BUSY_RETRY_MS = 60 * 1000;

export class OpenIdReissuer {
	readonly #reissue: OpenIdReissue;
	readonly #getRefreshEntry: OpenIdGetRefreshEntry;
	readonly #withLock: WithLock;

	#credentials: ExtendedVcEntity[] = [];
	readonly #listeners: Set<() => void> = new Set();
	#snapshot: OpenIdSnapshot = { notices: new Map() };
	#timer?: ReturnType<typeof setTimeout>;
	readonly #failures: Map<number, { attempts: number; retryAt: Date }> = new Map();
	/**
	 * Reissued batches that are still in the credential list until its next update.
	 */
	readonly #replaced: Set<number> = new Set();
	#online: boolean | null = null;
	#canRun = false;
	#running = false;
	#disposed = false;

	constructor({ reissue, getRefreshEntry, withLock }: OpenIdReissuerOptions) {
		this.#reissue = reissue;
		this.#getRefreshEntry = getRefreshEntry;
		this.#withLock = withLock;
	}

	setCredentials(credentials: ExtendedVcEntity[]): void {
		this.#credentials = credentials;

		const present = new Set(credentials.map(({ batchId }) => batchId));
		for (const batchId of this.#replaced) {
			if (!present.has(batchId)) this.#replaced.delete(batchId);
		}
		for (const batchId of this.#failures.keys()) {
			if (!present.has(batchId)) this.#failures.delete(batchId);
		}

		this.#update();
	}

	setCanRun(canRun: boolean): void {
		this.#canRun = canRun;
		this.#update();
	}

	setOnline(online: boolean | null): void {
		this.#online = online;
		this.#update();
	}

	recheck(): void {
		this.#update();
	}

	subscribe(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	getSnapshot(): OpenIdSnapshot {
		return this.#snapshot;
	}

	dispose(): void {
		logger.debug('[OpenId reissue] disposed');
		this.#disposed = true;
		clearTimeout(this.#timer);
		this.#listeners.clear();
		this.#snapshot = { notices: new Map() };
		this.#credentials = [];
		this.#failures.clear();
		this.#replaced.clear();
	}

	#update() {
		if (this.#disposed) return;
		clearTimeout(this.#timer);

		const now = new Date();
		const { queue, notices, earliest } = this.#plan(now);

		if (!sameNotices(notices, this.#snapshot.notices)) {
			logger.debug(
				'[OpenId reissue] notices changed',
				Object.fromEntries(notices),
			);
			this.#snapshot = { notices };
			for (const listener of this.#listeners) listener();
		}

		let delay: number | undefined;
		if (earliest) {
			// cap earliest to 2h
			delay = Math.min(earliest.getTime() - now.getTime(), 2 * 60 * 60 * 1000);
			this.#timer = setTimeout(() => this.#update(), delay);
		}

		logger.debug('[OpenId reissue] update', {
			queue,
			notices: Object.fromEntries(notices),
			canRun: this.#canRun,
			online: this.#online,
			running: this.#running,
			nextUpdateInSeconds:
				delay === undefined ? undefined : Math.round(delay / 1000),
		});

		if (this.#canRun && !this.#running && queue.length) {
			void this.#run(queue[0]);
		}
	}

	/**
	 * Sort every credential into one of three buckets: ready to reissue now
	 * (queue), held back for a reason worth showing (notices), or not due yet.
	 * `earliest` is the next moment worth waking up for.
	 */
	#plan(now: Date): {
		queue: number[];
		notices: Map<number, ReissueNotice>;
		earliest: Date | null;
	} {
		const queue: number[] = [];
		const notices = new Map<number, ReissueNotice>();
		let earliest: Date | null = null;

		const noteEarliest = (at: Date) => {
			if (!earliest || at < earliest) earliest = at;
		};

		for (const credential of this.#credentials) {
			const { batchId } = credential;
			if (this.#replaced.has(batchId)) continue;

			const refreshEntry = this.#getRefreshEntry(batchId);
			const dueAt = reissueDueAt(credential, now, refreshEntry?.reusePolicy);
			if (!dueAt) continue;

			if (dueAt > now) {
				noteEarliest(dueAt);
				continue;
			}

			const held = this.#heldBack(credential, refreshEntry, now);
			if (held) {
				if (held.notice) notices.set(batchId, held.notice);
				if (held.retryAt) noteEarliest(held.retryAt);
				continue;
			}

			// A batch that failed before is retried, but keeps saying so until
			// the retry succeeds.
			if (this.#failures.has(batchId)) {
				notices.set(batchId, ReissueNotice.REISSUE_FAILED);
			}

			queue.push(batchId);
		}

		return { queue, notices, earliest };
	}

	/**
	 * Why this batch can't be reissued right now, if it can't. `retryAt` says
	 * when the reason stops applying, when that is known.
	 */
	#heldBack(
		credential: ExtendedVcEntity,
		refreshEntry: OID4VCIRefreshEntry | null,
		now: Date,
	): { notice?: ReissueNotice; retryAt?: Date } | null {
		const blocker = reissueBlocker(credential, refreshEntry);
		if (blocker) return { notice: blocker };

		const failure = this.#failures.get(credential.batchId);
		if (failure && failure.retryAt > now) {
			return { notice: ReissueNotice.REISSUE_FAILED, retryAt: failure.retryAt };
		}

		// Not known yet: wait for the first check without telling the user anything.
		if (this.#online === null) return {};
		if (!this.#online) return { notice: ReissueNotice.OFFLINE };

		return null;
	}

	async #run(batchId: number): Promise<void> {
		logger.debug('[OpenId reissue] reissuing batch', batchId);
		this.#running = true;
		let ran = false;

		try {
			await this.#withLock(async (signal) => {
				if (this.#disposed) return;
				ran = true;
				const success = await this.#reissue(batchId, signal);
				// A page flow in this tab took over, it is not a failure.
				if (signal.aborted) {
					logger.debug('[OpenId reissue] cancelled for batch', batchId);
					return;
				}
				logger.debug(
					'[OpenId reissue] batch',
					batchId,
					success ? 'reissued' : 'failed',
				);
				if (success) {
					this.#failures.delete(batchId);
					this.#replaced.add(batchId);
				} else {
					this.#markFailed(batchId);
				}
			});
		} catch (error) {
			logger.debug('[OpenId reissue] reissue threw for batch', batchId, error);
			this.#markFailed(batchId);
		} finally {
			this.#running = false;
		}

		if (ran) {
			this.#update();
			return;
		}

		logger.debug(
			'[OpenId reissue] lock busy, retrying batch',
			batchId,
			'in',
			LOCK_BUSY_RETRY_MS / 1000,
			's',
		);
		if (this.#disposed) return;

		// Held by a page flow; one in this tab flips canRun when it ends, one in another tab doesn't.
		clearTimeout(this.#timer);
		this.#timer = setTimeout(() => this.#update(), LOCK_BUSY_RETRY_MS);
	}

	/**
	 * @todo stop retrying on invalid_grant once the backend passes it through
	 * instead of TOKEN_ERROR, a dead refresh token is retried every hour.
	 */
	#markFailed(batchId: number): void {
		const attempts = (this.#failures.get(batchId)?.attempts ?? 0) + 1;
		const delay = Math.min(
			RETRY_MIN_DELAY_MS * 2 ** (attempts - 1),
			RETRY_MAX_DELAY_MS,
		);

		this.#failures.set(batchId, {
			attempts,
			retryAt: new Date(Date.now() + delay),
		});

		logger.debug('[OpenId reissue] retrying batch', batchId, 'in', delay / 1000, 's');
	}
}
