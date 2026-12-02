import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import React from 'react';
import SessionContext, { type SessionContextValue } from './SessionContext';
import { WmpGroupProvider, useWmpGroups } from './WmpGroupContext';
import type { GroupInvite } from '@/lib/wmp-group/invitation';
import type { GroupPeer } from '@/lib/wmp-group/WmpGroupSession';

const invite: GroupInvite = {
	invitation: {
		provider: 'relay.example.org',
		sender: 'agent-1',
		nonce: 'inv-abc',
		relay: 'https://relay.example.org/wmp',
		purpose: 'join',
		session_id: 'ses-group',
		label: 'Demo',
		expires_at: new Date(Date.now() + 60_000).toISOString(),
		signature: 'sig',
	},
	relayUrl: 'https://relay.example.org/wmp',
	relayOrigin: 'https://relay.example.org',
	groupId: 'ses-group',
	label: 'Demo',
	expiresAt: new Date(Date.now() + 60_000),
};

function fakePeer() {
	return {
		createSession: vi.fn(async () => ({ wmp: { version: '0.2', session_id: 'ses-wallet' }, security: { mode: 'tls' } })),
		notify: vi.fn(async () => { }),
		call: vi.fn(async () => ({ wmp: {}, messages: [{ wmp_message_id: 'm1', params: { wmp: { sender: 'agent-1' }, body: { text: 'hi' } } }] })),
		closeSession: vi.fn(async () => { }),
		close: vi.fn(),
		token: 'tok-1' as string | undefined,
		resumeSession: vi.fn(async ({ params }: { params: { session_id: string } }) => ({
			wmp: { version: '0.2', session_id: params.session_id }, resumed: true, resumption_token: 'tok-2', missed_messages: 0, security: { mode: 'tls' },
		})),
	};
}

function setup(peer: ReturnType<typeof fakePeer>, startLoggedIn = true) {
	let loggedIn = startLoggedIn;
	const wrapper = ({ children }: { children: React.ReactNode }) => (
		<SessionContext.Provider value={{ isLoggedIn: loggedIn } as SessionContextValue}>
			<WmpGroupProvider joinOptions={{ peerFor: () => peer as unknown as GroupPeer, pollIntervalMs: 60_000, sender: 'wallet-1' }}>
				{children}
			</WmpGroupProvider>
		</SessionContext.Provider>
	);
	const hook = renderHook(() => useWmpGroups(), { wrapper });
	const logout = () => {
		loggedIn = false;
		hook.rerender();
	};
	const login = () => {
		loggedIn = true;
		hook.rerender();
	};
	return { ...hook, logout, login };
}

const savedRaw = () => window.sessionStorage.getItem('wmpGroups:v1');

describe('WmpGroupContext', () => {
	beforeEach(() => window.sessionStorage.clear());

	it('joins a group and exposes its messages', async () => {
		const peer = fakePeer();
		const { result } = setup(peer);
		let id = '';
		await act(async () => { id = await result.current.join(invite); });
		expect(id).toBe('ses-wallet');
		await waitFor(() => expect(result.current.groups[0]?.messages.map((m) => m.text)).toEqual(['hi']));
		expect(result.current.groups[0]).toMatchObject({ id: 'ses-wallet', label: 'Demo', relayOrigin: 'https://relay.example.org' });
	});

	it('sends to the joined group', async () => {
		const peer = fakePeer();
		const { result } = setup(peer);
		await act(async () => { await result.current.join(invite); });
		await act(async () => { await result.current.send('ses-wallet', 'hello'); });
		expect(peer.notify).toHaveBeenCalledWith('wmp.message.deliver', expect.objectContaining({ to: ['ses-group'], body: { text: 'hello' } }));
	});

	it('sends privately to one member', async () => {
		const peer = fakePeer();
		const { result } = setup(peer);
		await act(async () => { await result.current.join(invite); });
		await waitFor(() => expect(result.current.groups[0]?.messages).toHaveLength(1));
		await act(async () => { await result.current.send('ses-wallet', 'just you', 'agent-1'); });
		expect(peer.notify).toHaveBeenCalledWith('wmp.message.deliver', expect.objectContaining({ to: ['agent-1'], body: { text: 'just you', private: true } }));
		await waitFor(() => expect(result.current.groups[0]?.messages.at(-1)).toMatchObject({ private: true, to: 'agent-1' }));
	});

	it('leaves a group on request', async () => {
		const peer = fakePeer();
		const { result } = setup(peer);
		await act(async () => { await result.current.join(invite); });
		await act(async () => { await result.current.leave('ses-wallet'); });
		expect(peer.closeSession).toHaveBeenCalled();
		expect(result.current.groups).toEqual([]);
	});

	it('keeps the membership for a reload, and resumes it after the login is back', async () => {
		const peer = fakePeer();
		const first = setup(peer);
		await act(async () => { await first.result.current.join(invite); });
		expect(JSON.parse(savedRaw()!)[0]).toMatchObject({ sessionId: 'ses-wallet', resumptionToken: 'tok-1' });
		first.unmount(); // the page goes away (a login at the issuer)

		// The new page: briefly "not logged in" while the login is restored —
		// that must not drop the saved membership.
		const again = fakePeer();
		const second = setup(again, false);
		expect(savedRaw()).not.toBeNull();
		second.login();
		await waitFor(() => expect(second.result.current.groups.map((g) => g.id)).toEqual(['ses-wallet']));
		expect(again.resumeSession).toHaveBeenCalledWith({ params: expect.objectContaining({ session_id: 'ses-wallet', resumption_token: 'tok-1' }) });
		expect(again.createSession).not.toHaveBeenCalled();
	});

	it('drops a saved membership the relay will not resume', async () => {
		const peer = fakePeer();
		const first = setup(peer);
		await act(async () => { await first.result.current.join(invite); });
		first.unmount();
		const again = fakePeer();
		again.resumeSession.mockRejectedValueOnce(new Error('session expired'));
		const second = setup(again);
		await waitFor(() => expect(savedRaw()).toBeNull());
		expect(second.result.current.groups).toEqual([]);
	});

	it('drops every membership on logout', async () => {
		const peer = fakePeer();
		const { result, logout } = setup(peer);
		await act(async () => { await result.current.join(invite); });
		expect(result.current.groups).toHaveLength(1);
		act(() => logout());
		expect(peer.close).toHaveBeenCalled();
		expect(result.current.groups).toEqual([]);
		expect(savedRaw()).toBeNull();
	});
});