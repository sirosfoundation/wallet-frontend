import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { withLock, withLockOrSteal } from './lock';

vi.mock('@/logger', () => ({ logger: { warn: vi.fn(), debug: vi.fn() } }));

const original = Object.getOwnPropertyDescriptor(navigator, 'locks');

afterEach(() => {
	if (original) Object.defineProperty(navigator, 'locks', original);
	else Reflect.deleteProperty(navigator, 'locks');
	vi.useRealTimers();
});

beforeEach(() => {
	vi.clearAllMocks();
});

describe('withLock', () => {
	it('runs the task while holding the lock', async () => {
		const fake = fakeLocks();
		installLocks(fake);

		const task = vi.fn().mockResolvedValue(undefined);
		await withLock('flow', task);

		expect(task).toHaveBeenCalledTimes(1);
		expect(fake.calls[0].name).toBe('flow');
		expect(fake.calls[0].options).toMatchObject({ ifAvailable: true });
	});

	it('skips the task when another tab holds the lock', async () => {
		const fake = fakeLocks({ held: new Set(['flow']) });
		installLocks(fake);

		const task = vi.fn().mockResolvedValue(undefined);
		await withLock('flow', task);

		expect(task).not.toHaveBeenCalled();
	});

	it('runs the task directly when the browser has no Web Locks', async () => {
		removeLocks();

		const task = vi.fn().mockResolvedValue(undefined);
		await withLock('flow', task);

		expect(task).toHaveBeenCalledTimes(1);
	});

	it('skips the task when this tab already holds the lock and the browser has no Web Locks', async () => {
		removeLocks();

		let release!: () => void;
		const first = withLock('flow', () => new Promise<void>((resolve) => { release = resolve; }));

		const second = vi.fn().mockResolvedValue(undefined);
		await withLock('flow', second);

		expect(second).not.toHaveBeenCalled();

		release();
		await first;
	});

	it('releases its hold even when the task throws', async () => {
		installLocks(fakeLocks());

		let signal!: AbortSignal;
		await expect(
			withLock('flow', async (s) => {
				signal = s;
				throw new Error('boom');
			}),
		).rejects.toThrow('boom');

		const task = vi.fn().mockResolvedValue('ok');
		await expect(withLockOrSteal('flow', task, { timeout: 10 })).resolves.toBe(
			'ok',
		);

		// A stale local holder would have been aborted by the steal.
		expect(signal.aborted).toBe(false);
	});

	it('waits for its task instead of failing when another tab steals the lock', async () => {
		installStolenLocks();

		let release!: () => void;
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		let settled = false;

		const done = (async () => {
			await withLock('flow', () => blocked);
			settled = true;
		})();
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(settled).toBe(false);

		release();
		await done;

		expect(settled).toBe(true);
	});

	it('still reports the task error after another tab steals the lock', async () => {
		installStolenLocks();

		await expect(
			withLock('flow', async () => {
				await new Promise((resolve) => setTimeout(resolve, 0));
				throw new Error('boom');
			}),
		).rejects.toThrow('boom');
	});
});

describe('withLockOrSteal', () => {
	it('returns the task result', async () => {
		installLocks(fakeLocks());

		await expect(
			withLockOrSteal('flow', async () => 42, { timeout: 100 }),
		).resolves.toBe(42);
	});

	it('runs the task directly when the browser has no Web Locks', async () => {
		removeLocks();

		await expect(
			withLockOrSteal('flow', async () => 'direct', { timeout: 100 }),
		).resolves.toBe('direct');
	});

	it('aborts a withLock task in this tab and waits for it before running', async () => {
		installLocks(fakeLocks());

		const order: string[] = [];
		let release!: () => void;
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});

		const holder = withLock('flow', async (signal) => {
			signal.addEventListener('abort', () => {
				order.push('aborted');
				release();
			});
			await blocked;
			order.push('holder finished');
		});

		// Let withLock register itself as the local holder.
		await Promise.resolve();

		await withLockOrSteal(
			'flow',
			async () => {
				order.push('stealer ran');
			},
			{ timeout: 100 },
		);

		await holder;

		expect(order).toEqual(['aborted', 'holder finished', 'stealer ran']);
	});

	it('steals the lock when another tab still holds it after the timeout', async () => {
		const fake = fakeLocks({ held: new Set(['flow']) });
		installLocks(fake);

		const task = vi.fn().mockResolvedValue('stolen');
		await expect(withLockOrSteal('flow', task, { timeout: 5 })).resolves.toBe(
			'stolen',
		);

		expect(task).toHaveBeenCalledTimes(1);
		// First attempt waits on a signal, second one steals.
		expect(fake.calls.map((c) => c.options)).toEqual([
			expect.objectContaining({ signal: expect.anything() }),
			{ steal: true },
		]);
	});

	it('propagates an error thrown by the task rather than stealing', async () => {
		const fake = fakeLocks();
		installLocks(fake);

		await expect(
			withLockOrSteal(
				'flow',
				async () => {
					throw new Error('task failed');
				},
				{ timeout: 100 },
			),
		).rejects.toThrow('task failed');

		// The task did start, so no steal was attempted.
		expect(fake.calls).toHaveLength(1);
	});

	it('returns its task result when another tab steals the lock', async () => {
		installStolenLocks();

		await expect(
			withLockOrSteal(
				'flow',
				async () => {
					await new Promise((resolve) => setTimeout(resolve, 0));
					return 'done';
				},
				{ timeout: 100 },
			),
		).resolves.toBe('done');
	});
});

/**
 * A stand-in for the Web Locks API that records how it was asked for a lock.
 * `held` names locks another tab is pretending to hold: `ifAvailable` then
 * hands the callback null, and a signalled request never settles on its own.
 */
function fakeLocks({ held = new Set<string>() }: { held?: Set<string> } = {}) {
	const calls: { name: string; options: LockOptions }[] = [];

	const request = vi.fn(async (name: string, options: any, callback?: any) => {
		const cb = callback ?? options;
		const opts = callback ? options : {};
		calls.push({ name, options: opts });

		if (opts.ifAvailable && held.has(name)) return cb(null);

		if (opts.signal && held.has(name)) {
			// Mimic the browser: reject when the caller's own signal fires.
			await new Promise((_, reject) => {
				opts.signal.addEventListener(
					'abort',
					() => reject(opts.signal.reason),
					{ once: true },
				);
			});
		}

		if (opts.steal) held.delete(name);

		return cb({ name, mode: 'exclusive' } as Lock);
	});

	return { calls, request, held };
}

function installLocks(fake: ReturnType<typeof fakeLocks>) {
	Object.defineProperty(navigator, 'locks', {
		value: { request: fake.request },
		configurable: true,
		writable: true,
	});
}

function removeLocks() {
	Object.defineProperty(navigator, 'locks', {
		value: undefined,
		configurable: true,
		writable: true,
	});
}

/**
 * Locks that grant the request, then reject it the way a browser does when
 * another tab steals the lock, while the callback keeps running.
 */
function installStolenLocks() {
	Object.defineProperty(navigator, 'locks', {
		value: {
			request: async (
				_name: string,
				_options: LockOptions,
				callback: LockGrantedCallback<unknown>,
			) => {
				void Promise.allSettled([
					callback({ name: 'flow', mode: 'exclusive' } as Lock),
				]);
				throw new DOMException('The lock was stolen', 'AbortError');
			},
		},
		configurable: true,
		writable: true,
	});
}
