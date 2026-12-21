import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { withLock, withLockOrSteal } from './lock';

vi.mock('@/logger', () => ({ logger: { warn: vi.fn(), debug: vi.fn() } }));

/**
 * A stand-in for the Web Locks API that records how it was asked for a lock.
 * `held` names locks another tab is pretending to hold: `ifAvailable` then
 * hands the callback null, and a signalled request never settles on its own.
 */
function fakeLocks({ held = new Set<string>() }: { held?: Set<string> } = {}) {
	const calls: { name: string; options: LockOptions }[] = [];

	const request = vi.fn(
		async (name: string, options: any, callback?: any) => {
			const cb = callback ?? options;
			const opts = callback ? options : {};
			calls.push({ name, options: opts });

			if (opts.ifAvailable && held.has(name)) return cb(null);

			if (opts.signal && held.has(name)) {
				// Mimic the browser: reject when the caller's own signal fires.
				await new Promise((_, reject) => {
					opts.signal.addEventListener('abort', () =>
						reject(opts.signal.reason), { once: true });
				});
			}

			if (opts.steal) held.delete(name);

			return cb({ name, mode: 'exclusive' } as Lock);
		},
	);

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

const original = Object.getOwnPropertyDescriptor(navigator, 'locks');

afterEach(() => {
	if (original) Object.defineProperty(navigator, 'locks', original);
	else removeLocks();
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

	it('passes a signal that is not aborted while nothing wants the lock', async () => {
		installLocks(fakeLocks());

		let seen: AbortSignal | undefined;
		await withLock('flow', async (signal) => {
			seen = signal;
		});

		expect(seen?.aborted).toBe(false);
	});

	it('releases its hold even when the task throws', async () => {
		installLocks(fakeLocks());

		await expect(
			withLock('flow', async () => {
				throw new Error('boom');
			}),
		).rejects.toThrow('boom');

		// The hold is gone, so a later steal does not wait on it.
		const task = vi.fn().mockResolvedValue('ok');
		await expect(
			withLockOrSteal('flow', task, { timeout: 10 }),
		).resolves.toBe('ok');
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
		const blocked = new Promise<void>((resolve) => { release = resolve; });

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

		await withLockOrSteal('flow', async () => {
			order.push('stealer ran');
		}, { timeout: 100 });

		await holder;

		expect(order).toEqual(['aborted', 'holder finished', 'stealer ran']);
	});

	it('steals the lock when another tab still holds it after the timeout', async () => {
		const fake = fakeLocks({ held: new Set(['flow']) });
		installLocks(fake);

		const task = vi.fn().mockResolvedValue('stolen');
		await expect(
			withLockOrSteal('flow', task, { timeout: 5 }),
		).resolves.toBe('stolen');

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
			withLockOrSteal('flow', async () => {
				throw new Error('task failed');
			}, { timeout: 100 }),
		).rejects.toThrow('task failed');

		// The task did start, so no steal was attempted.
		expect(fake.calls).toHaveLength(1);
	});
});
