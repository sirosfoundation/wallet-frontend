import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WmpGroupSession, cleanDisplayName, type GroupPeer } from './WmpGroupSession';
import type { GroupInvite } from './invitation';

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

function fakePeer(mailbox: unknown[] = []) {
	const peer = {
		createSession: vi.fn(async () => ({ wmp: { version: '0.2', session_id: 'ses-wallet' }, security: { mode: 'tls' } })),
		notify: vi.fn(async () => { }),
		call: vi.fn(async () => ({ wmp: {}, messages: mailbox })),
		closeSession: vi.fn(async () => { }),
		close: vi.fn(),
		token: 'tok-1' as string | undefined,
		resumeSession: vi.fn(async ({ params }: { params: { session_id: string } }) => {
			peer.token = 'tok-2';
			return { wmp: { version: '0.2', session_id: params.session_id }, resumed: true, resumption_token: 'tok-2', missed_messages: 0, security: { mode: 'tls' } };
		}),
	};
	return peer as unknown as typeof peer & GroupPeer;
}

const polledText = (id: string, sender: string, text: string) => ({
	wmp_message_id: id,
	params: { wmp: { sender }, body: { text } },
});

describe('WmpGroupSession', () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it('joins with the invitation nonce only (no bearer) and the relay URL', async () => {
		const peer = fakePeer();
		const peerFor = vi.fn(() => peer);
		const session = await WmpGroupSession.join(invite, { pollIntervalMs: 1000, peerFor, sender: 'wallet-1' });
		expect(peerFor).toHaveBeenCalledWith('https://relay.example.org/wmp');
		expect(peer.createSession).toHaveBeenCalledWith({ sender: 'wallet-1', invitationNonce: 'inv-abc' });
		expect(session.sessionId).toBe('ses-wallet');
		expect(session.groupId).toBe('ses-group');
		session.dispose();
	});

	it('sends text to the group in the negotiated version', async () => {
		const peer = fakePeer();
		const session = await WmpGroupSession.join(invite, { pollIntervalMs: 1000, peerFor: () => peer, sender: 'wallet-1' });
		await session.send('  hello  ');
		expect(peer.notify).toHaveBeenCalledWith('wmp.message.deliver', {
			wmp: { version: '0.2', session_id: 'ses-wallet' },
			to: ['ses-group'],
			content_type: 'text/plain',
			body: { text: 'hello' },
		});
		expect(session.messages.map((m) => [m.text, m.own])).toEqual([['hello', true]]);
		await session.send('   ');
		expect(peer.notify).toHaveBeenCalledTimes(1);
		session.dispose();
	});

	it('polls messages once each, skipping its own echoes and non-text entries', async () => {
		const mailbox = [
			polledText('m1', 'agent-1', 'hi wallet'),
			polledText('m2', 'wallet-1', 'my own message'),
			{ wmp_message_id: 'm3', params: { body: { not: 'text' } } },
			{ wmp_message_id: 'm4', params: { wmp: { session_id: 'ses-wallet' }, body: { text: 'my own, by session' } } },
		];
		const peer = fakePeer(mailbox);
		const session = await WmpGroupSession.join(invite, { pollIntervalMs: 1000, peerFor: () => peer, sender: 'wallet-1' });
		const updates: number[] = [];
		session.subscribe((messages) => updates.push(messages.length));
		await session.poll();
		await session.poll();
		expect(session.messages.map((m) => [m.from, m.text, m.own])).toEqual([['agent-1', 'hi wallet', false]]);
		expect(peer.call).toHaveBeenCalledWith('wmp.message.poll', { wmp: { version: '0.2', session_id: 'ses-wallet' } });
		session.dispose();
	});

	it('keeps polling on the interval and survives a failed poll', async () => {
		const peer = fakePeer();
		peer.call.mockRejectedValueOnce(new Error('network'));
		const session = await WmpGroupSession.join(invite, { pollIntervalMs: 1000, peerFor: () => peer, sender: 'wallet-1' });
		await vi.advanceTimersByTimeAsync(3000);
		expect(peer.call.mock.calls.length).toBeGreaterThanOrEqual(3);
		session.dispose();
		const calls = peer.call.mock.calls.length;
		await vi.advanceTimersByTimeAsync(3000);
		expect(peer.call.mock.calls.length).toBe(calls);
	});

	it('leaves: closes the session on the relay, then the connection', async () => {
		const peer = fakePeer();
		const session = await WmpGroupSession.join(invite, { pollIntervalMs: 1000, peerFor: () => peer, sender: 'wallet-1' });
		await session.leave();
		expect(peer.closeSession).toHaveBeenCalledWith('user_left');
		expect(peer.close).toHaveBeenCalled();
		expect(session.isClosed).toBe(true);
		await expect(session.send('late')).rejects.toThrow();
	});

	it('closes the connection when the join fails', async () => {
		const peer = fakePeer();
		peer.createSession.mockRejectedValueOnce(new Error('invitation already used'));
		await expect(WmpGroupSession.join(invite, { pollIntervalMs: 1000, peerFor: () => peer })).rejects.toThrow('invitation already used');
		expect(peer.close).toHaveBeenCalled();
	});

	it('sends its display name with each message, and reads the others\' names', async () => {
		const mailbox = [{ wmp_message_id: 'm1', params: { wmp: { sender: 'wallet-2' }, body: { text: 'hi', name: '  Abebe\n K. ' } } }];
		const peer = fakePeer(mailbox);
		const session = await WmpGroupSession.join(invite, { pollIntervalMs: 1000, peerFor: () => peer, sender: 'wallet-1', displayName: ' Yitbarek ' });
		await session.poll();
		await session.send('hello');
		expect(peer.notify).toHaveBeenCalledWith('wmp.message.deliver', expect.objectContaining({ body: { text: 'hello', name: 'Yitbarek' } }));
		expect(session.messages.map((m) => [m.name, m.text, m.own])).toEqual([['Abebe K.', 'hi', false], ['Yitbarek', 'hello', true]]);
		session.dispose();
	});

	it('sends no name when none was chosen', async () => {
		const peer = fakePeer();
		const session = await WmpGroupSession.join(invite, { pollIntervalMs: 1000, peerFor: () => peer, sender: 'wallet-1', displayName: '   ' });
		await session.send('hello');
		expect(peer.notify).toHaveBeenCalledWith('wmp.message.deliver', expect.objectContaining({ body: { text: 'hello' } }));
		session.dispose();
	});

	it('cleans display names: one line, trimmed, at most 40 characters', () => {
		expect(cleanDisplayName('a\tb\u0000c')).toBe('a b c');
		expect(cleanDisplayName('x'.repeat(60))).toHaveLength(40);
		expect(cleanDisplayName('   ')).toBeUndefined();
		expect(cleanDisplayName(42)).toBeUndefined();
	});

	it('sends privately to one member that has written in the group', async () => {
		const mailbox = [{ wmp_message_id: 'm1', params: { wmp: { session_id: 'ses-a' }, body: { text: 'hello from A', name: 'A' } } }];
		const peer = fakePeer(mailbox);
		const session = await WmpGroupSession.join(invite, { pollIntervalMs: 1000, peerFor: () => peer, sender: 'wallet-1', displayName: 'B' });
		await session.poll();
		expect(session.privateRecipients).toEqual(['ses-a']);
		await session.send('only for A', 'ses-a');
		expect(peer.notify).toHaveBeenCalledWith('wmp.message.deliver', {
			wmp: { version: '0.2', session_id: 'ses-wallet' },
			to: ['ses-a'],
			content_type: 'text/plain',
			body: { text: 'only for A', name: 'B', private: true },
		});
		expect(session.messages.at(-1)).toMatchObject({ text: 'only for A', own: true, private: true, to: 'ses-a' });
		session.dispose();
	});

	it('refuses a private message to someone that has not written in the group', async () => {
		const peer = fakePeer();
		const session = await WmpGroupSession.join(invite, { pollIntervalMs: 1000, peerFor: () => peer, sender: 'wallet-1' });
		await expect(session.send('psst', 'ses-unknown')).rejects.toThrow();
		await expect(session.send('psst', 'ses-wallet')).rejects.toThrow();
		expect(peer.notify).not.toHaveBeenCalled();
		session.dispose();
	});

	it('marks the private messages it receives', async () => {
		const mailbox = [
			{ wmp_message_id: 'm1', params: { wmp: { session_id: 'ses-agent' }, body: { text: 'only for you', private: true } } },
			{ wmp_message_id: 'm2', params: { wmp: { session_id: 'ses-agent' }, body: { text: 'for all', private: 'yes' } } },
		];
		const peer = fakePeer(mailbox);
		const session = await WmpGroupSession.join(invite, { pollIntervalMs: 1000, peerFor: () => peer, sender: 'wallet-1' });
		await session.poll();
		expect(session.messages.map((m) => [m.text, m.private === true])).toEqual([['only for you', true], ['for all', false]]);
		session.dispose();
	});

	it('saves what a resume needs, and resumes with it after a reload', async () => {
		const first = fakePeer([polledText('m1', 'agent-1', 'hi wallet')]);
		const session = await WmpGroupSession.join(invite, { pollIntervalMs: 1000, peerFor: () => first, sender: 'wallet-1', displayName: 'Yitbarek' });
		await session.poll();
		await session.send('hello');
		const saved = session.toSaved();
		session.dispose();
		expect(saved).toMatchObject({ sessionId: 'ses-wallet', groupId: 'ses-group', sender: 'wallet-1', displayName: 'Yitbarek', resumptionToken: 'tok-1' });
		// Through JSON, as sessionStorage stores it.
		const restoredInput = JSON.parse(JSON.stringify(saved));

		const second = fakePeer([polledText('m1', 'agent-1', 'hi wallet'), polledText('m2', 'agent-1', 'welcome back')]);
		const resumed = await WmpGroupSession.resume(restoredInput, { pollIntervalMs: 1000, peerFor: () => second });
		expect(second.resumeSession).toHaveBeenCalledWith({ params: { wmp: { version: '0.2' }, session_id: 'ses-wallet', resumption_token: 'tok-1' } });
		await resumed.poll();
		// m1 is not shown twice; the rotated token is what the next save keeps.
		expect(resumed.messages.map((m) => m.text)).toEqual(['hi wallet', 'hello', 'welcome back']);
		expect(resumed.toSaved()?.resumptionToken).toBe('tok-2');
		expect(resumed.invite.expiresAt).toBeInstanceOf(Date);
		await resumed.send('again');
		expect(new Set(resumed.messages.map((m) => m.id)).size).toBe(resumed.messages.length);
		resumed.dispose();
	});

	it('gives up a membership the relay will not resume', async () => {
		const peer = fakePeer();
		peer.resumeSession.mockResolvedValueOnce({ wmp: { version: '0.2' }, resumed: false, missed_messages: 0, security: { mode: 'tls' } } as never);
		const saved = { invite: { ...invite, expiresAt: invite.expiresAt.toISOString() }, sessionId: 's', groupId: 'g', sender: 'w', version: '0.2', resumptionToken: 't', messages: [] };
		await expect(WmpGroupSession.resume(saved, { pollIntervalMs: 1000, peerFor: () => peer })).rejects.toThrow();
		expect(peer.close).toHaveBeenCalled();
	});

	it('saves nothing without a token, or once left', async () => {
		const peer = fakePeer();
		const session = await WmpGroupSession.join(invite, { pollIntervalMs: 1000, peerFor: () => peer, sender: 'wallet-1' });
		peer.token = undefined;
		expect(session.toSaved()).toBeNull();
		peer.token = 'tok';
		await session.leave();
		expect(session.toSaved()).toBeNull();
	});

	it('uses a fresh random participant id per join by default', async () => {
		const a = fakePeer();
		const b = fakePeer();
		const s1 = await WmpGroupSession.join(invite, { pollIntervalMs: 1000, peerFor: () => a });
		const s2 = await WmpGroupSession.join(invite, { pollIntervalMs: 1000, peerFor: () => b });
		expect(s1.sender).toMatch(/^wallet-[0-9a-f]{18}$/);
		expect(s1.sender).not.toBe(s2.sender);
		s1.dispose();
		s2.dispose();
	});
});