import React, { useState } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import SessionContext from '@/context/SessionContext';
import { NotificationType } from '@/lib/notifications/resources';
import type { Notification } from '@/lib/notifications/resources';
import NotificationBanners from './NotificationBanners';

const notifications = vi.fn<() => readonly Notification[]>();
vi.mock('@/hooks/useNotifications', () => ({
	useNotifications: () => notifications(),
}));

// The three banners are covered by their own tests; here they only need to be
// identifiable and to expose the onClose NotificationBanners hands them.
// Each factory is inlined because vi.mock is hoisted above any local helper.
vi.mock('./NotificationOfflineWarning', () => ({
	default: ({ onClose }: { onClose?: () => void }) => (
		<button data-testid="offline" onClick={onClose}>offline</button>
	),
}));
vi.mock('./banners/CredentialChangedBanner', () => ({
	default: ({ onClose }: { onClose?: () => void }) => (
		<button data-testid="changed" onClick={onClose}>changed</button>
	),
}));
vi.mock('./banners/RefreshNeededBanner', () => ({
	default: ({ onClose }: { onClose?: () => void }) => (
		<button data-testid="refresh" onClick={onClose}>refresh</button>
	),
}));

// A real useState pair, so dismissal actually re-renders.
vi.mock('@/hooks/useStorage', () => ({
	useSessionStorage: (_key: string, initial: string[]) => useState(initial),
}));

const changed = (id: string): Notification => ({
	id,
	type: NotificationType.CREDENTIAL_CHANGED,
	subject: { kind: 'credential', id: '1' },
} as Notification);

const refreshNeeded = (id: string): Notification => ({
	id,
	type: NotificationType.REFRESH_NEEDED,
	computed: true,
	subject: { kind: 'credential', id: '1' },
} as Notification);

const renderBanners = () =>
	render(
		<SessionContext.Provider
			value={{ api: { useClearOnClearSession: (pair: unknown) => pair } } as any}
		>
			<NotificationBanners />
		</SessionContext.Provider>,
	);

beforeEach(() => {
	vi.clearAllMocks();
	notifications.mockReturnValue([]);
});

describe('NotificationBanners', () => {
	it('always offers the offline banner, which decides for itself whether to show', () => {
		renderBanners();

		expect(screen.getByTestId('offline')).toBeInTheDocument();
	});

	it('omits banners that have no notifications', () => {
		renderBanners();

		expect(screen.queryByTestId('changed')).not.toBeInTheDocument();
		expect(screen.queryByTestId('refresh')).not.toBeInTheDocument();
	});

	it('shows the credential-changed banner when such a notification exists', () => {
		notifications.mockReturnValue([changed('c1')]);
		renderBanners();

		expect(screen.getByTestId('changed')).toBeInTheDocument();
		expect(screen.queryByTestId('refresh')).not.toBeInTheDocument();
	});

	it('shows the refresh-needed banner when such a notification exists', () => {
		notifications.mockReturnValue([refreshNeeded('r1')]);
		renderBanners();

		expect(screen.getByTestId('refresh')).toBeInTheDocument();
		expect(screen.queryByTestId('changed')).not.toBeInTheDocument();
	});

	it('shows both banners when both kinds are present', () => {
		notifications.mockReturnValue([changed('c1'), refreshNeeded('r1')]);
		renderBanners();

		expect(screen.getByTestId('changed')).toBeInTheDocument();
		expect(screen.getByTestId('refresh')).toBeInTheDocument();
	});

	it('hides a banner once dismissed', () => {
		notifications.mockReturnValue([changed('c1')]);
		renderBanners();

		fireEvent.click(screen.getByTestId('changed'));

		expect(screen.queryByTestId('changed')).not.toBeInTheDocument();
	});

	it('dismissing one banner leaves the others alone', () => {
		notifications.mockReturnValue([changed('c1'), refreshNeeded('r1')]);
		renderBanners();

		fireEvent.click(screen.getByTestId('changed'));

		expect(screen.queryByTestId('changed')).not.toBeInTheDocument();
		expect(screen.getByTestId('refresh')).toBeInTheDocument();
		expect(screen.getByTestId('offline')).toBeInTheDocument();
	});

	it('shows the banner again when a notification it had not seen arrives', () => {
		notifications.mockReturnValue([changed('c1')]);
		const { rerender } = renderBanners();

		fireEvent.click(screen.getByTestId('changed'));
		expect(screen.queryByTestId('changed')).not.toBeInTheDocument();

		// A second credential changes: not every key is hidden any more.
		notifications.mockReturnValue([changed('c1'), changed('c2')]);
		rerender(
			<SessionContext.Provider
				value={{ api: { useClearOnClearSession: (pair: unknown) => pair } } as any}
			>
				<NotificationBanners />
			</SessionContext.Provider>,
		);

		expect(screen.getByTestId('changed')).toBeInTheDocument();
	});

	it('ignores notification types it has no banner for', () => {
		notifications.mockReturnValue([
			{ id: 'x', type: 'something-else', subject: { kind: 'credential', id: '1' } } as unknown as Notification,
		]);
		renderBanners();

		expect(screen.queryByTestId('changed')).not.toBeInTheDocument();
		expect(screen.queryByTestId('refresh')).not.toBeInTheDocument();
	});
});
