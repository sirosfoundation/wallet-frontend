import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExtendedVcEntity } from '@/context/CredentialsContext';
import { OpenIdReissuer } from './OpenIdReissuer';
import { ReissueNotice } from './resources';
import { reissueBlocker, reissueDueAt } from './rules';
import type { OpenIdReissue, WithLock } from './types';

vi.mock('./rules', () => ({
	reissueDueAt: vi.fn(),
	reissueBlocker: vi.fn(),
}));

const PAST = new Date('2000-01-01T00:00:00Z');
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

describe('OpenIdReissuer', () => {
	let reissuer: OpenIdReissuer | undefined;

	beforeEach(() => {
		vi.mocked(reissueDueAt).mockReset().mockReturnValue(PAST);
		vi.mocked(reissueBlocker).mockReset().mockReturnValue(undefined);
	});

	afterEach(() => {
		reissuer?.dispose();
		reissuer = undefined;
	});

	it('reissues a due credential once it may run', async () => {
		const reissue = vi.fn<OpenIdReissue>().mockResolvedValue(true);
		reissuer = createReissuer(reissue);

		reissuer.setCredentials([credential(1)]);
		expect(reissue).not.toHaveBeenCalled();

		reissuer.setCanRun(true);
		await settle();

		expect(reissue).toHaveBeenCalledWith(1, expect.any(AbortSignal));
	});

	it('does not reissue a credential that is not due', async () => {
		vi.mocked(reissueDueAt).mockReturnValue(null);
		const reissue = vi.fn<OpenIdReissue>().mockResolvedValue(true);
		reissuer = createReissuer(reissue);

		reissuer.setCanRun(true);
		reissuer.setCredentials([credential(1)]);
		await settle();

		expect(reissue).not.toHaveBeenCalled();
	});

	it('does not reissue a replaced credential again before the list catches up', async () => {
		const reissue = vi.fn<OpenIdReissue>().mockResolvedValue(true);
		reissuer = createReissuer(reissue);

		reissuer.setCanRun(true);
		reissuer.setCredentials([credential(1)]);
		await settle();
		reissuer.recheck();
		await settle();

		expect(reissue).toHaveBeenCalledTimes(1);
		expect(reissuer.getSnapshot().notices.size).toBe(0);
	});

	it('forgets a replaced credential once it leaves the list', async () => {
		const reissue = vi.fn<OpenIdReissue>().mockResolvedValue(true);
		reissuer = createReissuer(reissue);

		reissuer.setCanRun(true);
		reissuer.setCredentials([credential(1)]);
		await settle();
		reissuer.setCredentials([]);
		reissuer.setCredentials([credential(1)]);
		await settle();

		expect(reissue).toHaveBeenCalledTimes(2);
	});

	it('shows a failed notice after a failed reissue', async () => {
		const reissue = vi.fn<OpenIdReissue>().mockResolvedValue(false);
		reissuer = createReissuer(reissue);

		reissuer.setCanRun(true);
		reissuer.setCredentials([credential(1)]);
		await settle();

		expect(reissuer.getSnapshot().notices.get(1)).toBe(ReissueNotice.REISSUE_FAILED);
	});

	it('treats a throwing reissue as failed', async () => {
		const reissue = vi.fn<OpenIdReissue>().mockRejectedValue(new Error('network'));
		reissuer = createReissuer(reissue);

		reissuer.setCanRun(true);
		reissuer.setCredentials([credential(1)]);
		await settle();

		expect(reissuer.getSnapshot().notices.get(1)).toBe(ReissueNotice.REISSUE_FAILED);
	});

	it('does not treat a cancelled reissue as failed', async () => {
		let controller = new AbortController();
		const reissue = vi.fn<OpenIdReissue>().mockImplementationOnce(async () => {
			// Like a page flow taking over: it blocks updates and cancels this one.
			reissuer!.setCanRun(false);
			controller.abort();
			return false;
		}).mockResolvedValue(true);
		reissuer = createReissuer(reissue, (task) => {
			controller = new AbortController();
			return task(controller.signal);
		});

		reissuer.setCanRun(true);
		reissuer.setCredentials([credential(1)]);
		await settle();
		expect(reissuer.getSnapshot().notices.size).toBe(0);

		reissuer.setCanRun(true);
		await settle();
		expect(reissue).toHaveBeenCalledTimes(2);
	});

	it('waits before retrying a failed credential', async () => {
		const reissue = vi.fn<OpenIdReissue>().mockResolvedValue(false);
		reissuer = createReissuer(reissue);

		reissuer.setCanRun(true);
		reissuer.setCredentials([credential(1)]);
		await settle();
		reissuer.recheck();
		await settle();

		expect(reissue).toHaveBeenCalledTimes(1);
	});

	it('forgets failures of credentials that left the list', async () => {
		const reissue = vi.fn<OpenIdReissue>().mockResolvedValue(false);
		reissuer = createReissuer(reissue);

		reissuer.setCanRun(true);
		reissuer.setCredentials([credential(1)]);
		await settle();
		reissuer.setCredentials([]);
		reissuer.setCredentials([credential(1)]);
		await settle();

		expect(reissue).toHaveBeenCalledTimes(2);
	});

	it('shows a blocker as the notice and does not reissue', async () => {
		vi.mocked(reissueBlocker).mockReturnValue(ReissueNotice.NO_REFRESH_TOKEN);
		const reissue = vi.fn<OpenIdReissue>().mockResolvedValue(true);
		reissuer = createReissuer(reissue);

		reissuer.setCanRun(true);
		reissuer.setCredentials([credential(1)]);
		await settle();

		expect(reissue).not.toHaveBeenCalled();
		expect(reissuer.getSnapshot().notices.get(1)).toBe(ReissueNotice.NO_REFRESH_TOKEN);
	});

	it('shows an offline notice instead of reissuing while offline', async () => {
		const reissue = vi.fn<OpenIdReissue>().mockResolvedValue(true);
		reissuer = createReissuer(reissue);

		reissuer.setOnline(false);
		reissuer.setCanRun(true);
		reissuer.setCredentials([credential(1)]);
		await settle();

		expect(reissue).not.toHaveBeenCalled();
		expect(reissuer.getSnapshot().notices.get(1)).toBe(ReissueNotice.OFFLINE);
	});

	it('waits silently until it knows whether it is online', async () => {
		const reissue = vi.fn<OpenIdReissue>().mockResolvedValue(true);
		reissuer = createReissuer(reissue);

		reissuer.setOnline(null);
		reissuer.setCanRun(true);
		reissuer.setCredentials([credential(1)]);
		await settle();

		expect(reissue).not.toHaveBeenCalled();
		expect(reissuer.getSnapshot().notices.size).toBe(0);

		reissuer.setOnline(true);
		await settle();

		expect(reissue).toHaveBeenCalledWith(1, expect.any(AbortSignal));
	});

	it('tells listeners only when the notices change', async () => {
		vi.mocked(reissueBlocker).mockReturnValue(ReissueNotice.HARDWARE_BOUND);
		reissuer = createReissuer(vi.fn<OpenIdReissue>());
		const listener = vi.fn();
		reissuer.subscribe(listener);

		reissuer.setCredentials([credential(1)]);
		reissuer.recheck();

		expect(listener).toHaveBeenCalledTimes(1);
	});

	describe('over time', () => {
		beforeEach(() => {
			vi.useFakeTimers();
		});

		afterEach(() => {
			vi.useRealTimers();
		});

		it('retries a failed credential after 1 minute, then after 2', async () => {
			const reissue = vi.fn<OpenIdReissue>().mockResolvedValue(false);
			reissuer = createReissuer(reissue);

			reissuer.setCanRun(true);
			reissuer.setCredentials([credential(1)]);
			await vi.advanceTimersByTimeAsync(0);
			expect(reissue).toHaveBeenCalledTimes(1);

			await vi.advanceTimersByTimeAsync(MINUTE - 1);
			expect(reissue).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(1);
			expect(reissue).toHaveBeenCalledTimes(2);

			await vi.advanceTimersByTimeAsync(2 * MINUTE - 1);
			expect(reissue).toHaveBeenCalledTimes(2);
			await vi.advanceTimersByTimeAsync(1);
			expect(reissue).toHaveBeenCalledTimes(3);
		});

		it('never waits longer than 1 hour between retries', async () => {
			const reissue = vi.fn<OpenIdReissue>().mockResolvedValue(false);
			reissuer = createReissuer(reissue);

			reissuer.setCanRun(true);
			reissuer.setCredentials([credential(1)]);
			await vi.advanceTimersByTimeAsync(0);

			// 1, 2, 4, 8, 16 and 32 minutes; the next would be 64.
			for (const minutes of [1, 2, 4, 8, 16, 32]) {
				await vi.advanceTimersByTimeAsync(minutes * MINUTE);
			}
			expect(reissue).toHaveBeenCalledTimes(7);

			await vi.advanceTimersByTimeAsync(HOUR - 1);
			expect(reissue).toHaveBeenCalledTimes(7);
			await vi.advanceTimersByTimeAsync(1);
			expect(reissue).toHaveBeenCalledTimes(8);
		});

		it('does not retry early when rechecked during the wait', async () => {
			const reissue = vi.fn<OpenIdReissue>().mockResolvedValue(false);
			reissuer = createReissuer(reissue);

			reissuer.setCanRun(true);
			reissuer.setCredentials([credential(1)]);
			await vi.advanceTimersByTimeAsync(MINUTE / 2);
			reissuer.recheck();
			await vi.advanceTimersByTimeAsync(0);

			expect(reissue).toHaveBeenCalledTimes(1);
		});

		it('reissues due credentials one at a time, in order', async () => {
			let finishFirst: (success: boolean) => void = () => {};
			const reissue = vi.fn<OpenIdReissue>()
				.mockImplementationOnce(() => new Promise((resolve) => { finishFirst = resolve; }))
				.mockResolvedValue(true);
			reissuer = createReissuer(reissue);

			reissuer.setCanRun(true);
			reissuer.setCredentials([credential(1), credential(2)]);
			await vi.advanceTimersByTimeAsync(0);
			expect(reissue.mock.calls.map(([batchId]) => batchId)).toEqual([1]);

			finishFirst(true);
			await vi.advanceTimersByTimeAsync(0);
			expect(reissue.mock.calls.map(([batchId]) => batchId)).toEqual([1, 2]);
		});

		it('retries a minute after finding the lock busy in another tab', async () => {
			const reissue = vi.fn<OpenIdReissue>().mockResolvedValue(true);
			let busy = true;
			reissuer = createReissuer(reissue, async (task) => {
				if (!busy) await task(new AbortController().signal);
			});

			reissuer.setCanRun(true);
			reissuer.setCredentials([credential(1)]);
			await vi.advanceTimersByTimeAsync(0);
			expect(reissue).not.toHaveBeenCalled();

			busy = false;
			await vi.advanceTimersByTimeAsync(MINUTE - 1);
			expect(reissue).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect(reissue).toHaveBeenCalledTimes(1);
		});

		it('does not retry after dispose', async () => {
			const reissue = vi.fn<OpenIdReissue>().mockResolvedValue(false);
			reissuer = createReissuer(reissue);

			reissuer.setCanRun(true);
			reissuer.setCredentials([credential(1)]);
			await vi.advanceTimersByTimeAsync(0);
			reissuer.dispose();
			await vi.advanceTimersByTimeAsync(HOUR);

			expect(reissue).toHaveBeenCalledTimes(1);
		});
	});
});

function createReissuer(
	reissue: OpenIdReissue,
	withLock: WithLock = (task) => task(new AbortController().signal),
): OpenIdReissuer {
	const instance = new OpenIdReissuer({
		reissue,
		getRefreshEntry: () => null,
		withLock,
	});
	instance.setOnline(true);

	return instance;
}

function credential(batchId: number): ExtendedVcEntity {
	return { batchId } as ExtendedVcEntity;
}

/**
 * Lets the queued reissue and the update after it finish.
 */
function settle(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 0));
}
