import { logger } from '@/logger';

/**
 * Tasks from `withLock` running in this tab, by lock name.
 */
const localHolders = new Map<
	string,
	{ controller: AbortController; done: Promise<unknown> }
>();

/**
 * Run `task` while holding the Web Lock `name`, shared across tabs. If another
 * tab already holds the lock, `task` is skipped instead of queued. Browsers
 * without Web Locks run `task` directly.
 *
 * `signal` aborts when `withLockOrSteal` in this tab wants the lock.
 */
export async function withLock(
	name: string,
	task: (signal: AbortSignal) => Promise<void>,
): Promise<void> {
	const run = async () => {
		const controller = new AbortController();
		const done = task(controller.signal);
		localHolders.set(name, { controller, done: Promise.allSettled([done]) });
		try {
			await done;
		} finally {
			localHolders.delete(name);
		}
	};

	if (!navigator.locks) {
		await run();
		return;
	}

	await navigator.locks.request(name, { ifAvailable: true }, async (lock) => {
		if (lock) {
			await run();
		}
	});
}

/**
 * Run `task` while holding the Web Lock `name`. A `withLock` task in this tab
 * is aborted and awaited first. A holder in another tab gets up to `timeout`
 * ms, after which the lock is taken from it and its task keeps running.
 * Browsers without Web Locks run `task` directly.
 */
export async function withLockOrSteal<T>(
	name: string,
	task: () => Promise<T>,
	{ timeout }: { timeout: number },
): Promise<T> {
	// Tasks in the same tab share in-memory state (e.g. DPoP keys),
	// so never run alongside one.
	const local = localHolders.get(name);
	if (local) {
		local.controller.abort();
		await local.done;
	}

	if (!navigator.locks) {
		return task();
	}

	let started = false;
	try {
		return await navigator.locks.request(
			name,
			{ signal: AbortSignal.timeout(timeout) },
			() => {
				started = true;
				return task();
			},
		);
	} catch (error) {
		if (
			started ||
			!(error instanceof DOMException && error.name === 'TimeoutError')
		) {
			throw error;
		}

		logger.warn(`Lock "${name}" still held after ${timeout} ms; taking it`);
		return navigator.locks.request(name, { steal: true }, task);
	}
}
