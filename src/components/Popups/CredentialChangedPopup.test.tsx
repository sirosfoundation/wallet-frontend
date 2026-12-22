import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import Modal from 'react-modal';
import { NotificationContext } from '@/context/NotificationContext';
import { NotificationType } from '@/lib/notifications/resources';
import type { Notification } from '@/lib/notifications/resources';
import CredentialChangedPopup from './CredentialChangedPopup';

vi.mock('react-i18next', () => ({
	useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
	// Render the key and the name so the chosen message is assertable.
	Trans: ({ i18nKey, values }: { i18nKey: string; values?: { credentialName?: string } }) => (
		<span>
			{i18nKey}
			<span data-testid="credential-name">{values?.credentialName}</span>
		</span>
	),
}));

vi.mock('wallet-common', async (importOriginal) => ({
	...(await importOriginal<object>()),
	formatDate: (value: unknown) => `date(${String(value)})`,
}));

vi.mock('@/lib/verifiable-credentials', async (importOriginal) => ({
	...(await importOriginal<object>()),
	claimLabel: (path: string[]) => path.join('.'),
}));

vi.mock('@/lib/utils', async (importOriginal) => ({
	...(await importOriginal<object>()),
	// Treat only strings that already look like a data URI as images.
	ensureStringIsImageDataUri: (v: string) => (v.startsWith('data:image/') ? v : undefined),
}));

const error = vi.fn();
vi.mock('@/logger', () => ({ logger: { error: (...a: unknown[]) => error(...a) } }));

const notifications = vi.fn<() => readonly Notification[]>();
vi.mock('@/hooks/useNotifications', () => ({
	useNotifications: () => notifications(),
}));

const dismiss = vi.fn();

beforeEach(() => {
	vi.clearAllMocks();
	dismiss.mockResolvedValue(undefined);
	notifications.mockReturnValue([]);
	Modal.setAppElement(document.createElement('div'));
});

describe('CredentialChangedPopup', () => {
	it('renders nothing when there are no notifications', () => {
		expect(renderPopup().container).toBeEmptyDOMElement();
	});

	it('renders nothing when the notifications are for another batch', () => {
		notifications.mockReturnValue([changed('n1', { changes: [] }, '2')]);

		expect(renderPopup().container).toBeEmptyDOMElement();
	});

	it('ignores notifications of other types', () => {
		notifications.mockReturnValue([
			{ id: 'n1', type: NotificationType.REFRESH_NEEDED, subject: { kind: 'credential', id: '1' } } as unknown as Notification,
		]);

		expect(renderPopup().container).toBeEmptyDOMElement();
	});

	it('explains when the credential could not be compared', () => {
		notifications.mockReturnValue([changed('n1', { error: 'parse-failed' })]);
		renderPopup();

		expect(screen.getByText('credentialChangedPopup.couldNotCompare')).toBeInTheDocument();
		expect(screen.queryByRole('table')).not.toBeInTheDocument();
	});

	it('lists a changed claim with its before and after values', () => {
		notifications.mockReturnValue([
			changed('n1', { changes: [{ path: ['given_name'], before: 'Helen', after: 'Nizhoni' }] }),
		]);
		renderPopup();

		expect(screen.getByText('given_name')).toBeInTheDocument();
		expect(screen.getByText('date(Helen)')).toBeInTheDocument();
		expect(screen.getByText('date(Nizhoni)')).toBeInTheDocument();
	});

	it('merges the changes of several notifications', () => {
		notifications.mockReturnValue([
			changed('n1', { changes: [{ path: ['a'], before: 1, after: 2 }] }),
			changed('n2', { changes: [{ path: ['b'], before: 3, after: 4 }] }),
		]);
		renderPopup();

		expect(screen.getByText('a')).toBeInTheDocument();
		expect(screen.getByText('b')).toBeInTheDocument();
	});

	it('says only that a claim changed when neither value is known', () => {
		notifications.mockReturnValue([
			changed('n1', { changes: [{ path: ['photo'], before: undefined, after: undefined }] }),
		]);
		renderPopup();

		expect(screen.getByText('credentialChangedPopup.changed')).toBeInTheDocument();
	});

	describe('value formatting', () => {
		it.each([
			['undefined', undefined],
			['null', null],
			['an empty string', ''],
		])('renders %s as a dash', (_name, value) => {
			withValue(value);
			expect(beforeCell().textContent).toBe('-');
		});

		it('renders an image data URI as an image', () => {
			withValue('data:image/png;base64,AAA');

			expect(screen.getByRole('presentation', { hidden: true }))
				.toHaveAttribute('src', 'data:image/png;base64,AAA');
		});

		it('renders an empty array as a dash', () => {
			withValue([]);
			expect(beforeCell().textContent).toBe('-');
		});

		it('joins array items', () => {
			withValue(['a', 'b']);
			expect(screen.getByText('date(a), date(b)')).toBeInTheDocument();
		});

		it('renders a null array item as a dash', () => {
			withValue([null, 'b']);
			expect(screen.getByText('-, date(b)')).toBeInTheDocument();
		});

		it('stringifies an object array item as JSON', () => {
			withValue([{ a: 1 }]);
			expect(screen.getByText('{"a":1}')).toBeInTheDocument();
		});

		it('stringifies an object value as JSON', () => {
			withValue({ nested: true });
			expect(screen.getByText('{"nested":true}')).toBeInTheDocument();
		});

		it('renders a number as-is', () => {
			withValue(7);
			expect(screen.getByText('7')).toBeInTheDocument();
		});
	});

	it('dismisses every matching notification when closed', async () => {
		notifications.mockReturnValue([
			changed('n1', { changes: [] }),
			changed('n2', { changes: [] }),
		]);
		renderPopup();

		fireEvent.click(screen.getByRole('button', { name: 'credentialChangedPopup.dismiss' }));

		await waitFor(() => expect(dismiss).toHaveBeenCalledWith(['n1', 'n2']));
	});

	it('logs but does not throw when dismissing fails', async () => {
		dismiss.mockRejectedValue(new Error('offline'));
		notifications.mockReturnValue([changed('n1', { changes: [] })]);
		renderPopup();

		fireEvent.click(screen.getByRole('button', { name: 'credentialChangedPopup.dismiss' }));

		await waitFor(() => expect(error).toHaveBeenCalled());
	});

	it('survives having no notification inbox', async () => {
		notifications.mockReturnValue([changed('n1', { changes: [] })]);
		render(
			<NotificationContext.Provider value={undefined as any}>
				<CredentialChangedPopup batchId="1" credentialName="Press Pass" />
			</NotificationContext.Provider>,
		);

		fireEvent.click(screen.getByRole('button', { name: 'credentialChangedPopup.dismiss' }));

		await waitFor(() => expect(error).not.toHaveBeenCalled());
	});

	it('falls back to a placeholder name for an unnamed credential', () => {
		notifications.mockReturnValue([changed('n1', { changes: [] })]);
		renderPopup({ credentialName: null });

		expect(screen.getByText('credentialChangedPopup.description')).toBeInTheDocument();
		expect(screen.getByTestId('credential-name').textContent)
			.toBe('credentialChangedPopup.unnamedCredential');
	});
});

function changed(
	id: string,
	payload: Record<string, unknown>,
	batchId = '1',
): Notification {
	return {
		id,
		type: NotificationType.CREDENTIAL_CHANGED,
		subject: { kind: 'credential', id: batchId },
		payload,
	} as unknown as Notification;
}

function renderPopup(props: Partial<React.ComponentProps<typeof CredentialChangedPopup>> = {}) {
	return render(
		<NotificationContext.Provider value={{ inbox: { dismiss } } as any}>
			<CredentialChangedPopup batchId="1" credentialName="Press Pass" {...props} />
		</NotificationContext.Provider>,
	);
}

/**
 * Renders a single change of claim `v` from `before` to 'x'.
 */
function withValue(before: unknown) {
	notifications.mockReturnValue([
		changed('n1', { changes: [{ path: ['v'], before, after: 'x' }] }),
	]);
	renderPopup();
}

function beforeCell() {
	return screen.getByText('date(x)').closest('tr')!.querySelector('td')!;
}
