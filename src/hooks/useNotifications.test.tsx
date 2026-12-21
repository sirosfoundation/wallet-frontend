import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { NotificationContext } from '@/context/NotificationContext';
import { OpenIdReissuanceContext } from '@/context/OpenIdReissuanceContext';
import { useNotifications } from './useNotifications';

const refreshNeededNotifications = vi.fn();
vi.mock('@/lib/notifications/producers/refresh-needed', () => ({
	refreshNeededNotifications: (...a: unknown[]) => refreshNeededNotifications(...a),
}));

/** A minimal external store standing in for the reissuer. */
const makeReissuer = (notices: unknown) => {
	let listener: (() => void) | undefined;
	// A fresh object per change: useSyncExternalStore compares by identity.
	let snapshot = { notices };
	return {
		subscribe: vi.fn((onChange: () => void) => {
			listener = onChange;
			return () => { listener = undefined; };
		}),
		getSnapshot: () => snapshot,
		emit: (next: unknown) => {
			snapshot = { notices: next };
			listener?.();
		},
		get hasListener() { return listener !== undefined; },
	};
};

const wrapper = (stored: unknown, reissuer: unknown) =>
	({ children }: React.PropsWithChildren) => (
		<NotificationContext.Provider value={stored as any}>
			<OpenIdReissuanceContext.Provider value={reissuer as any}>
				{children}
			</OpenIdReissuanceContext.Provider>
		</NotificationContext.Provider>
	);

beforeEach(() => {
	vi.clearAllMocks();
	refreshNeededNotifications.mockReturnValue([]);
});

describe('useNotifications', () => {
	it('is empty with no context at all', () => {
		const { result } = renderHook(() => useNotifications(), {
			wrapper: wrapper(undefined, null),
		});

		expect(result.current).toEqual([]);
	});

	it('returns the stored notifications', () => {
		const notifications = [{ id: 'n1' }];
		const { result } = renderHook(() => useNotifications(), {
			wrapper: wrapper({ notifications }, null),
		});

		expect(result.current).toBe(notifications);
	});

	it('returns the same array when nothing is computed', () => {
		const notifications = [{ id: 'n1' }];
		const { result, rerender } = renderHook(() => useNotifications(), {
			wrapper: wrapper({ notifications }, null),
		});
		const first = result.current;
		rerender();

		expect(result.current).toBe(first);
	});

	it('appends the notifications computed from reissue notices', () => {
		refreshNeededNotifications.mockReturnValue([{ id: 'computed' }]);
		const reissuer = makeReissuer({ 1: 'REFRESH_NEEDED' });

		const { result } = renderHook(() => useNotifications(), {
			wrapper: wrapper({ notifications: [{ id: 'stored' }] }, reissuer),
		});

		expect(refreshNeededNotifications).toHaveBeenCalledWith({ 1: 'REFRESH_NEEDED' });
		expect(result.current.map((n: any) => n.id)).toEqual(['stored', 'computed']);
	});

	it('computes notifications even with nothing stored', () => {
		refreshNeededNotifications.mockReturnValue([{ id: 'computed' }]);

		const { result } = renderHook(() => useNotifications(), {
			wrapper: wrapper(undefined, makeReissuer({})),
		});

		expect(result.current.map((n: any) => n.id)).toEqual(['computed']);
	});

	it('does not compute anything without a reissuer', () => {
		const { result } = renderHook(() => useNotifications(), {
			wrapper: wrapper({ notifications: [] }, null),
		});

		expect(refreshNeededNotifications).not.toHaveBeenCalled();
		expect(result.current).toEqual([]);
	});

	it('subscribes to the reissuer and unsubscribes on unmount', () => {
		const reissuer = makeReissuer({});
		const { unmount } = renderHook(() => useNotifications(), {
			wrapper: wrapper({ notifications: [] }, reissuer),
		});

		expect(reissuer.subscribe).toHaveBeenCalled();
		expect(reissuer.hasListener).toBe(true);

		unmount();
		expect(reissuer.hasListener).toBe(false);
	});

	it('recomputes when the reissuer reports a change', () => {
		const reissuer = makeReissuer({});
		refreshNeededNotifications.mockReturnValue([]);

		const { result } = renderHook(() => useNotifications(), {
			wrapper: wrapper({ notifications: [] }, reissuer),
		});
		expect(result.current).toEqual([]);

		refreshNeededNotifications.mockReturnValue([{ id: 'late' }]);
		act(() => { reissuer.emit({ 2: 'REFRESH_NEEDED' }); });

		expect(result.current.map((n: any) => n.id)).toEqual(['late']);
	});
});
