import React, { useContext } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import SessionContext from './SessionContext';
import { PrivateDataContext } from './PrivateDataContext';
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
		/**
		 * Lets a test push a new snapshot the way the real inbox would.
		 */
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

const setExtensions = vi.fn();

let provided: React.ContextType<typeof NotificationContext>;

beforeEach(() => {
	vi.clearAllMocks();
	inboxes.length = 0;
	storages.length = 0;
	setExtensions.mockResolvedValue(undefined);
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
	});

	describe('the storage handed to the inbox', () => {
		it('reads the notification extension out of wallet state', () => {
			const entries = { n1: 'stored' };
			render(tree({
				walletState: { extensions: { [WalletStateExtension.NOTIFICATIONS]: entries } },
			}));

			expect(storages[0].read()).toBe(entries);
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

		it('fails the removal when saving fails', async () => {
			setExtensions.mockRejectedValue(new Error('permit expired'));
			render(tree());

			await expect(storages[0].remove(['n1'])).rejects.toThrow('permit expired');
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
	});
});

type Opts = {
	isLoggedIn?: boolean;
	walletState?: unknown;
};

function Probe() {
	provided = useContext(NotificationContext);
	return <span data-testid="count">{provided?.notifications.length ?? -1}</span>;
}

function tree({
	isLoggedIn = true,
	walletState = { extensions: {} },
}: Opts = {}) {
	const privateData = { state: walletState, setExtensions };

	return (
		<SessionContext.Provider value={{ isLoggedIn } as any}>
			<PrivateDataContext.Provider
				value={{ state: walletState, privateData } as any}
			>
				<NotificationContextProvider><Probe /></NotificationContextProvider>
			</PrivateDataContext.Provider>
		</SessionContext.Provider>
	);
}
