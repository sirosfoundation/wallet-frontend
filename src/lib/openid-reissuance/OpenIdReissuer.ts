import type { ExtendedVcEntity } from '@/context/CredentialsContext';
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

export class OpenIdReissuer {
	readonly #reissue: OpenIdReissue;
	readonly #getRefreshEntry: OpenIdGetRefreshEntry;
	readonly #withLock: WithLock;

	#credentials: ExtendedVcEntity[] = [];
	#listeners: Set<() => void> = new Set();
	#snapshot: OpenIdSnapshot = { notices: new Map() };
	#timer?: ReturnType<typeof setTimeout>;
	#failures: Map<number, { attempts: number; retryAt: Date }> = new Map();
	/**
	 * Reissued batches that are still in the credential list until its next update.
	 */
	#replaced: Set<number> = new Set();
	#canRun = false;
	#online = true;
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

	setOnline(online: boolean): void {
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
		const queue: number[] = [];
		const notices = new Map<number, ReissueNotice>();

		let earliest: Date | null = null;

		for (const credential of this.#credentials) {
			if (this.#replaced.has(credential.batchId)) continue;

			const refreshEntry = this.#getRefreshEntry(credential.batchId);
			const dueAt = reissueDueAt(credential, now, refreshEntry?.reusePolicy);
			if (!dueAt) continue;

			const dueNow = dueAt <= now;

			if (!dueNow && (!earliest || dueAt < earliest)) {
				earliest = dueAt;
			}

			if (dueNow) {
				const blocker = reissueBlocker(credential, refreshEntry);

				if (blocker) {
					notices.set(credential.batchId, blocker);
					continue;
				}

				const failure = this.#failures.get(credential.batchId);

				if (failure && failure.retryAt > now) {
					notices.set(credential.batchId, ReissueNotice.REISSUE_FAILED);
					if (!earliest || failure.retryAt < earliest) {
						earliest = failure.retryAt;
					}
					continue;
				}

				if (!this.#online) {
					notices.set(credential.batchId, ReissueNotice.OFFLINE);
					continue;
				}

				if (failure) {
					notices.set(credential.batchId, ReissueNotice.REISSUE_FAILED);
				}

				queue.push(credential.batchId);
			}
		}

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

	async #run(batchId: number): Promise<void> {
		logger.debug('[OpenId reissue] reissuing batch', batchId);
		this.#running = true;
		let ran = false;

		try {
			await this.#withLock(async (signal) => {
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

		if (!ran) {
			logger.debug(
				'[OpenId reissue] lock busy, waiting for the next update',
				batchId,
			);
		}

		// Lock busy: a page flow is running,
		// its end flips canRun and triggers an update.
		if (ran) this.#update();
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
