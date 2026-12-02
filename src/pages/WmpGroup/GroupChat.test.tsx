import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import GroupChat from './GroupChat';
import type { JoinedGroup } from '@/context/WmpGroupContext';

const send = vi.fn(async () => { });
let group: JoinedGroup;

vi.mock('@/context/WmpGroupContext', () => ({
	useWmpGroups: () => ({ groups: [group], send, leave: vi.fn() }),
}));
vi.mock('@/context/TenantContext', () => ({ useTenant: () => ({ buildPath: (p: string) => `/${p}` }) }));
vi.mock('react-router', () => ({ useNavigate: () => vi.fn(), useParams: () => ({ groupId: 'ses-me' }) }));
vi.mock('react-i18next', () => ({
	useTranslation: () => ({ t: (key: string, o?: Record<string, string>) => (o?.name ? `${key}:${o.name}` : key) }),
}));
vi.mock('@/logger', () => ({ logger: { warn: vi.fn() } }));

describe('GroupChat', () => {
	beforeEach(() => {
		send.mockClear();
		group = {
			id: 'ses-me',
			label: 'Demo',
			relayOrigin: 'https://relay.example.org',
			joinedAt: 0,
			messages: [
				{ id: 'm1', from: 'ses-a', name: 'Abebe', text: 'hello from A', at: 0, own: false },
				{ id: 'm2', from: 'ses-agent', text: 'only for you', at: 1, own: false, private: true },
				{ id: 'own-1', from: 'wallet-me', text: 'psst', at: 2, own: true, private: true, to: 'ses-a' },
			],
		};
	});

	it('marks private messages, both received and sent', () => {
		render(<GroupChat />);
		expect(screen.getByText('wmpGroup.privateFrom')).toBeTruthy();
		expect(screen.getByText('wmpGroup.privateTo:Abebe')).toBeTruthy();
	});

	it('replies privately until switched back to the group', async () => {
		render(<GroupChat />);
		fireEvent.click(screen.getAllByText('wmpGroup.replyPrivately')[0]);
		expect(screen.getByText('wmpGroup.privateTo:Abebe', { selector: 'span' })).toBeTruthy();

		const box = screen.getByPlaceholderText('wmpGroup.privatePlaceholder');
		fireEvent.change(box, { target: { value: 'just you' } });
		fireEvent.submit(box.closest('form')!);
		await waitFor(() => expect(send).toHaveBeenCalledWith('ses-me', 'just you', 'ses-a'));

		// Still private for the next message, until cancelled.
		fireEvent.click(screen.getByText('wmpGroup.backToGroup'));
		const groupBox = screen.getByPlaceholderText('wmpGroup.messagePlaceholder');
		fireEvent.change(groupBox, { target: { value: 'to all' } });
		fireEvent.submit(groupBox.closest('form')!);
		await waitFor(() => expect(send).toHaveBeenLastCalledWith('ses-me', 'to all', undefined));
	});
});