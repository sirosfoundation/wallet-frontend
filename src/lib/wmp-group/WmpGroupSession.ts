import { Peer, HttpSseTransport, type SessionResumeParams, type SessionResumeResult } from '@sirosfoundation/wmp-js';
import { logger } from '@/logger';
import type { GroupInvite } from './invitation';

/** A message in a joined group. */
export type GroupMessage = {
	/** The relay's message id (or a local id for the wallet's own messages). */
	id: string;
	/** The sender's participant id, as the relay reports it (its session id). */
	from: string;
	/** The sender's self-chosen display name, if it sent one (not verified). */
	name?: string;
	text: string;
	/** When the wallet received (or sent) it, ms since the epoch. */
	at: number;
	/** Whether this wallet sent it. */
	own: boolean;
	/** Sent to one member only, not to the whole group. */
	private?: boolean;
	/** For this wallet's own private messages: the member it went to. */
	to?: string;
};

/** The slice of a wmp-js Peer this module uses (a test can pass a fake). */
export type GroupPeer = Pick<Peer, 'createSession' | 'notify' | 'call' | 'closeSession' | 'close' | 'token'> & {
	// wmp-js accepts explicit params here (a session this peer does not hold
	// yet: the one saved before a reload); its typing only names lastReceivedId.
	resumeSession(opts: { params: SessionResumeParams }): Promise<SessionResumeResult>;
};

/** What survives a page reload: enough to resume the membership (no invite needed). */
export type SavedGroupSession = {
	invite: Omit<GroupInvite, 'expiresAt'> & { expiresAt: string };
	sessionId: string;
	groupId: string;
	sender: string;
	displayName?: string;
	version: string;
	/** The relay's resumption token: single use, rotated by every resume. */
	resumptionToken: string;
	messages: GroupMessage[];
};

export type JoinOptions = {
	/** Poll interval for new messages, ms. */
	pollIntervalMs: number;
	/** Builds the peer for a relay (tests replace it). */
	peerFor?: (relayUrl: string) => GroupPeer;
	/** The participant id the wallet joins as. Default: a fresh random one per join. */
	sender?: string;
	/** A self-chosen name sent with each message (others see it, unverified). */
	displayName?: string;
};

const MAX_MESSAGES = 200;
/** Messages kept across a reload (the rest are only in the running page). */
const MAX_SAVED_MESSAGES = 50;
/** Longest display name accepted (sent or received). */
export const MAX_DISPLAY_NAME = 40;

/** A display name as it may be shown: single-line, trimmed, length-capped; or undefined. */
export function cleanDisplayName(name: unknown): string | undefined {
	if (typeof name !== 'string') return undefined;
	// Control characters (line breaks, tabs, NUL…) become spaces: one line only.
	const singleLine = Array.from(name, (c) => (c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f ? ' ' : c)).join('');
	const clean = singleLine.replace(/\s+/g, ' ').trim().slice(0, MAX_DISPLAY_NAME);
	return clean || undefined;
}

function defaultPeerFor(relayUrl: string): GroupPeer {
	// HTTP POST for requests; the event stream is not opened (messages are
	// polled), so no EventSource or bearer is involved.
	return new Peer(new HttpSseTransport(relayUrl, `${relayUrl}/events`), { callTimeout: 15_000 }) as unknown as GroupPeer;
}

function randomSender(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(9));
	return 'wallet-' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** The text, sender and display name of a polled relay message, or null if it carries no text. */
function readPolled(m: any): { id: string | null; from: string; name?: string; text: string; private: boolean } | null {
	const text = m?.params?.body?.text;
	if (typeof text !== 'string' || text.length === 0) return null;
	const from = m?.params?.wmp?.sender ?? m?.wmp?.sender ?? m?.params?.wmp?.session_id ?? m?.wmp?.session_id ?? 'peer';
	return {
		id: typeof m?.wmp_message_id === 'string' ? m.wmp_message_id : null,
		from: String(from),
		name: cleanDisplayName(m?.params?.body?.name),
		text,
		// The sender's own marking: the relay delivered it to this wallet only.
		private: m?.params?.body?.private === true,
	};
}

/**
 * One joined WMP group: joins with the invitation's nonce (no account on the
 * relay), polls the group's messages, sends text messages to the group or
 * privately to one member, and leaves.
 * The context saves it (toSaved) so a reload can resume it (resume).
 */
export class WmpGroupSession {
	readonly messages: GroupMessage[] = [];
	private readonly seen = new Set<string>();
	private readonly listeners = new Set<(messages: GroupMessage[]) => void>();
	private timer: ReturnType<typeof setInterval> | null = null;
	private polling = false;
	private closed = false;
	private localSeq = 0;

	private constructor(
		private readonly peer: GroupPeer,
		readonly invite: GroupInvite,
		/** This wallet's session on the relay. */
		readonly sessionId: string,
		/** The group the messages go to. */
		readonly groupId: string,
		readonly sender: string,
		/** The name sent with this wallet's messages, if any. */
		readonly displayName: string | undefined,
		private readonly version: string,
		private readonly pollIntervalMs: number,
	) { }

	/** Join the invitation's group and start polling for messages. */
	static async join(invite: GroupInvite, options: JoinOptions): Promise<WmpGroupSession> {
		const peer = (options.peerFor ?? defaultPeerFor)(invite.relayUrl);
		const sender = options.sender ?? randomSender();
		let result;
		try {
			result = await peer.createSession({ sender, invitationNonce: invite.invitation.nonce });
		} catch (e) {
			peer.close();
			throw e;
		}
		const sessionId = result?.wmp?.session_id;
		if (typeof sessionId !== 'string' || !sessionId) {
			peer.close();
			throw new Error('The relay did not return a session for this invitation.');
		}
		const session = new WmpGroupSession(
			peer,
			invite,
			sessionId,
			invite.groupId ?? sessionId,
			sender,
			cleanDisplayName(options.displayName),
			result.wmp?.version ?? '0.1',
			options.pollIntervalMs,
		);
		session.startPolling();
		return session;
	}

	/**
	 * Resume a membership saved before a page reload (wmp.session.resume with
	 * the saved resumption token). Throws when the relay refuses (expired,
	 * closed, or the token was already used): the membership is then gone.
	 */
	static async resume(saved: SavedGroupSession, options: Pick<JoinOptions, 'pollIntervalMs' | 'peerFor'>): Promise<WmpGroupSession> {
		const peer = (options.peerFor ?? defaultPeerFor)(saved.invite.relayUrl);
		let result: SessionResumeResult;
		try {
			result = await peer.resumeSession({
				params: {
					wmp: { version: saved.version },
					session_id: saved.sessionId,
					resumption_token: saved.resumptionToken,
				},
			});
		} catch (e) {
			peer.close();
			throw e;
		}
		if (result?.resumed !== true) {
			peer.close();
			throw new Error('The relay did not resume this membership.');
		}
		const session = new WmpGroupSession(
			peer,
			{ ...saved.invite, expiresAt: new Date(saved.invite.expiresAt) },
			saved.sessionId,
			saved.groupId,
			saved.sender,
			cleanDisplayName(saved.displayName),
			result.wmp?.version ?? saved.version,
			options.pollIntervalMs,
		);
		for (const m of saved.messages ?? []) {
			session.messages.push(m);
			// The relay's ids: a resumed poll may return them again.
			if (!m.id.startsWith('own-') && !m.id.startsWith('in-')) session.seen.add(m.id);
		}
		// Local ids continue after the restored ones (they are React keys).
		session.localSeq = session.messages.length;
		session.startPolling();
		return session;
	}

	/** What to keep for a resume after a reload (null when there is no token to resume with). */
	toSaved(): SavedGroupSession | null {
		const token = this.peer.token;
		if (this.closed || !token) return null;
		return {
			invite: { ...this.invite, expiresAt: this.invite.expiresAt.toISOString() },
			sessionId: this.sessionId,
			groupId: this.groupId,
			sender: this.sender,
			displayName: this.displayName,
			version: this.version,
			resumptionToken: token,
			messages: this.messages.slice(-MAX_SAVED_MESSAGES),
		};
	}

	/** Get notified with the full message list whenever it changes. Returns an unsubscribe function. */
	subscribe(listener: (messages: GroupMessage[]) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	get isClosed(): boolean {
		return this.closed;
	}

	/** The members a private message can go to: the others that have written in the group. */
	get privateRecipients(): string[] {
		return [...new Set(this.messages.filter((m) => !m.own).map((m) => m.from))];
	}

	/**
	 * Send a text message to every member of the group, or, with `to`,
	 * privately to that one member (a member that has written in the group).
	 */
	async send(text: string, to?: string): Promise<void> {
		const trimmed = text.trim();
		if (!trimmed) return;
		if (this.closed) throw new Error('This group was left.');
		if (to !== undefined && !this.privateRecipients.includes(to)) {
			throw new Error('A private message can only go to a member that has written in this group.');
		}
		const body: Record<string, unknown> = { text: trimmed };
		if (this.displayName) body.name = this.displayName;
		if (to) body.private = true;
		await this.peer.notify('wmp.message.deliver', {
			wmp: this.envelope(),
			to: [to ?? this.groupId],
			content_type: 'text/plain',
			body,
		});
		this.append({
			id: `own-${++this.localSeq}`,
			from: this.sender,
			name: this.displayName,
			text: trimmed,
			at: Date.now(),
			own: true,
			...(to ? { private: true, to } : {}),
		});
	}

	/** Fetch new messages once (also what the timer runs). */
	async poll(): Promise<void> {
		if (this.closed || this.polling) return;
		this.polling = true;
		try {
			const polled: any = await this.peer.call('wmp.message.poll', { wmp: this.envelope() });
			for (const raw of polled?.messages ?? []) {
				const m = readPolled(raw);
				if (!m) continue;
				// The relay echoes the wallet's own messages back: they are
				// already in the list.
				if (m.from === this.sender || m.from === this.sessionId) continue;
				if (m.id) {
					if (this.seen.has(m.id)) continue;
					this.seen.add(m.id);
				}
				this.append({
					id: m.id ?? `in-${++this.localSeq}`,
					from: m.from,
					name: m.name,
					text: m.text,
					at: Date.now(),
					own: false,
					...(m.private ? { private: true } : {}),
				});
			}
		} catch (e) {
			logger.warn('wmp group: poll failed', (e as Error)?.message);
		} finally {
			this.polling = false;
		}
	}

	/** Leave the group: end this wallet's session on the relay and stop polling. */
	async leave(): Promise<void> {
		if (this.closed) return;
		this.stop();
		try {
			await this.peer.closeSession('user_left');
		} catch (e) {
			logger.warn('wmp group: closing the session failed', (e as Error)?.message);
		}
		this.peer.close();
	}

	/** Stop without telling the relay (the page or the login ends). */
	dispose(): void {
		if (this.closed) return;
		this.stop();
		this.peer.close();
	}

	private stop(): void {
		this.closed = true;
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
		this.listeners.clear();
	}

	private startPolling(): void {
		this.timer = setInterval(() => { void this.poll(); }, this.pollIntervalMs);
		void this.poll();
	}

	private envelope() {
		return { version: this.version, session_id: this.sessionId };
	}

	private append(message: GroupMessage): void {
		this.messages.push(message);
		if (this.messages.length > MAX_MESSAGES) this.messages.splice(0, this.messages.length - MAX_MESSAGES);
		const snapshot = [...this.messages];
		for (const listener of this.listeners) listener(snapshot);
	}
}