import React, { useContext } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import SessionContext from './SessionContext';
import { NotificationContext } from './NotificationContext';
import { WalletStateExtension } from '@/services/WalletStateSchema';
import { NotificationContextProvider } from './NotificationContextProvider';

const inboxes: any[] = [];
const storages: any[] = [];

vi.mock('@/lib/notifications', () => ({
	NotificationInbox: class {
		#listeners = new Set<() => void>();
		#snapshot: unknown[] = [];
		dispose = vi.fn();
		subscribe = vi.fn((onChange: () => void) => {
			this.#listeners.add(onChange);
			return () => this.#listeners.delete(onChange);
		});
		getSnapshot = () => this.#snapshot;
		/** Lets a test push a new snapshot the way the real inbox would. */
		emit = (next: unknown[]) => {
			this.#snapshot = next;
			this.#listeners.forEach((l) => l());
		};
		constructor({ storage }: { storage: unknown }) {
			storages.push(storage);
			inboxes.push(this);
		}
	},
}));

const commit = vi.fn();
const setExtensions = vi.fn();
const updatePrivateData = vi.fn();

let provided: React.ContextType<typeof NotificationContext>;
const Probe = () => {
	provided = useContext(NotificationContext);
	return <span data-testid="count">{provided?.notifications.length ?? -1}</span>;
};

type Opts = { isLoggedIn?: boolean; walletState?: unknown };

const tree = ({ isLoggedIn = true, walletState = { extensions: {} } }: Opts = {}) => (
	<SessionContext.Provider
		value={{
			isLoggedIn,
			keystore: { getCalculatedWalletState: () => walletState, setExtensions },
			api: { updatePrivateData },
		} as any}
	>
		<NotificationContextProvider><Probe /></NotificationContextProvider>
	</SessionContext.Provider>
);

beforeEach(() => {
	vi.clearAllMocks();
	inboxes.length = 0;
	storages.length = 0;
	setExtensions.mockResolvedValue([null, { private: true }, commit]);
	updatePrivateData.mockResolvedValue(undefined);
	commit.mockResolvedValue(undefined);
});

describe('NotificationContextProvider', () => {
	describe('lifecycle', () => {
		it('provides no inbox while logged out', () => {
			render(tree({ isLoggedIn: false }));

			expect(inboxes).toHaveLength(0);
			expect(provided?.inbox).toBeNull();
		});

		it('reports no notifications while logged out', () => {
			render(tree({ isLoggedIn: false }));

			expect(screen.getByTestId('count')).toHaveTextContent('0');
		});

		it('creates an inbox once logged in', () => {
			render(tree());

			expect(inboxes).toHaveLength(1);
			expect(provided?.inbox).toBe(inboxes[0]);
		});

		it('disposes the inbox on unmount', () => {
			render(tree()).unmount();

			expect(inboxes[0].dispose).toHaveBeenCalledTimes(1);
		});

		it('disposes the inbox and clears the context on logout', () => {
			const { rerender } = render(tree());

			rerender(tree({ isLoggedIn: false }));

			expect(inboxes[0].dispose).toHaveBeenCalledTimes(1);
			expect(provided?.inbox).toBeNull();
		});
	});

	describe('notifications', () => {
		it('exposes what the inbox holds', () => {
			render(tree());

			act(() => { inboxes[0].emit([{ id: 'n1' }, { id: 'n2' }]); });

			expect(screen.getByTestId('count')).toHaveTextContent('2');
			expect(provided?.notifications.map((n: any) => n.id)).toEqual(['n1', 'n2']);
		});

		it('subscribes to the inbox', () => {
			render(tree());

			expect(inboxes[0].subscribe).toHaveBeenCalled();
		});
	});

	describe('the storage handed to the inbox', () => {
		it('reads the notification extension out of wallet state', () => {
			const entries = { n1: 'stored' };
			render(tree({
				walletState: { extensions: { [WalletStateExtension.NOTIFICATIONS]: entries } },
			}));

			expect(storages[0].read()).toBe(entries);
		});

		it('reads undefined when wallet state has no notifications', () => {
			render(tree({ walletState: { extensions: {} } }));

			expect(storages[0].read()).toBeUndefined();
		});

		it('reads undefined when there is no wallet state at all', () => {
			render(tree({ walletState: null }));

			expect(storages[0].read()).toBeUndefined();
		});

		it('removes notifications by nulling their extension entries', async () => {
			render(tree());

			await storages[0].remove(['n1', 'n2']);

			expect(setExtensions).toHaveBeenCalledWith([
				{ namespace: WalletStateExtension.NOTIFICATIONS, key: 'n1', value: null },
				{ namespace: WalletStateExtension.NOTIFICATIONS, key: 'n2', value: null },
			]);
		});

		it('persists and commits the removal', async () => {
			render(tree());

			await storages[0].remove(['n1']);

			expect(updatePrivateData).toHaveBeenCalledWith({ private: true });
			expect(commit).toHaveBeenCalledTimes(1);
		});

		it('does not commit when persisting fails', async () => {
			updatePrivateData.mockRejectedValue(new Error('offline'));
			render(tree());

			await expect(storages[0].remove(['n1'])).rejects.toThrow('offline');
			expect(commit).not.toHaveBeenCalled();
		});

		it('notifies listeners when wallet state changes', () => {
			const listener = vi.fn();
			const { rerender } = render(tree());
			storages[0].onChange(listener);

			rerender(tree({ walletState: { extensions: { changed: true } } }));

			expect(listener).toHaveBeenCalled();
		});

		it('stops notifying a listener once it unsubscribes', () => {
			const listener = vi.fn();
			const { rerender } = render(tree());
			storages[0].onChange(listener)();

			rerender(tree({ walletState: { extensions: { changed: true } } }));

			expect(listener).not.toHaveBeenCalled();
		});

		it('keeps using the current keystore after a re-render', async () => {
			const { rerender } = render(tree());
			rerender(tree({ walletState: { extensions: { later: true } } }));

			await storages[0].remove(['n1']);

			expect(setExtensions).toHaveBeenCalledTimes(1);
		});
	});
});
