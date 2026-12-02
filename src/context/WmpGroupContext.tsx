import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import SessionContext from './SessionContext';
import { WMP_GROUP_POLL_INTERVAL_MS, WMP_GROUP_RELAYS, WMP_GROUPS_ENABLED } from '@/config';
import { readGroupInvite, type GroupInvite } from '@/lib/wmp-group/invitation';
import type { GroupMessage, JoinOptions, WmpGroupSession } from '@/lib/wmp-group/WmpGroupSession';
import { clearSavedGroups, loadSavedGroups, saveGroups } from '@/lib/wmp-group/savedGroups';
import { logger } from '@/logger';

/** A joined group, as the pages see it. */
export type JoinedGroup = {
	/** The local key (the wallet's session id on the relay). */
	id: string;
	label?: string;
	relayOrigin: string;
	joinedAt: number;
	messages: GroupMessage[];
};

export type WmpGroupContextValue = {
	enabled: boolean;
	groups: JoinedGroup[];
	/** Check a scanned invitation without contacting anything (throws InviteError). */
	readInvite: (scanned: string) => GroupInvite;
	/** Join the invitation's group, under a self-chosen display name; returns the joined group's id. */
	join: (invite: GroupInvite, displayName?: string) => Promise<string>;
	/** Send to the whole group, or with `to` privately to one member (its id as `from` shows it). */
	send: (groupId: string, text: string, to?: string) => Promise<void>;
	leave: (groupId: string) => Promise<void>;
};

const WmpGroupContext = createContext<WmpGroupContextValue>({
	enabled: false,
	groups: [],
	readInvite: () => { throw new Error('WMP groups are not available'); },
	join: async () => { throw new Error('WMP groups are not available'); },
	send: async () => { },
	leave: async () => { },
});

export const useWmpGroups = () => useContext(WmpGroupContext);

type Props = {
	children: React.ReactNode;
	/** For tests: replaces the relay connection. */
	joinOptions?: Partial<JoinOptions>;
};

export const WmpGroupProvider = ({ children, joinOptions }: Props) => {
	const { isLoggedIn } = useContext(SessionContext);
	const sessions = useRef(new Map<string, WmpGroupSession>());
	const joinedAt = useRef(new Map<string, number>());
	const [groups, setGroups] = useState<JoinedGroup[]>([]);

	// Keep the memberships for a resume after a reload (e.g. a login at an issuer).
	const persist = useCallback(() => {
		saveGroups([...sessions.current.values()].flatMap((s) => {
			const saved = s.toSaved();
			return saved ? [saved] : [];
		}));
	}, []);

	const refresh = useCallback(() => {
		persist();
		setGroups([...sessions.current.values()].map((s) => ({
			id: s.sessionId,
			label: s.invite.label,
			relayOrigin: s.invite.relayOrigin,
			joinedAt: joinedAt.current.get(s.sessionId) ?? Date.now(),
			messages: [...s.messages],
		})));
	}, [persist]);

	const track = useCallback((session: WmpGroupSession) => {
		sessions.current.set(session.sessionId, session);
		if (!joinedAt.current.has(session.sessionId)) joinedAt.current.set(session.sessionId, Date.now());
		session.subscribe(() => refresh());
	}, [refresh]);

	// The memberships live only for the logged-in session. Right after a page
	// load the wallet is briefly "not logged in" while it restores the login,
	// so only a real logout (logged in → logged out) drops the saved ones.
	const wasLoggedIn = useRef(false);
	const resumed = useRef(false);
	useEffect(() => {
		if (isLoggedIn) {
			wasLoggedIn.current = true;
			return;
		}
		for (const s of sessions.current.values()) s.dispose();
		sessions.current.clear();
		joinedAt.current.clear();
		setGroups([]);
		if (wasLoggedIn.current) {
			wasLoggedIn.current = false;
			resumed.current = false;
			clearSavedGroups();
		}
	}, [isLoggedIn]);

	// After a reload: resume the saved memberships (each token works once).
	useEffect(() => {
		if (!isLoggedIn || resumed.current) return;
		resumed.current = true;
		const saved = loadSavedGroups();
		if (saved.length === 0) return;
		(async () => {
			const { WmpGroupSession } = await import('@/lib/wmp-group/WmpGroupSession');
			for (const entry of saved) {
				if (sessions.current.has(entry.sessionId)) continue;
				try {
					track(await WmpGroupSession.resume(entry, { pollIntervalMs: WMP_GROUP_POLL_INTERVAL_MS, ...joinOptions }));
				} catch (e) {
					logger.warn('wmp group: a saved membership could not be resumed', (e as Error)?.message);
				}
			}
			// Saves the rotated tokens, and drops the memberships that are gone.
			refresh();
		})();
	}, [isLoggedIn, joinOptions, track, refresh]);

	// And end with the page.
	useEffect(() => () => {
		for (const s of sessions.current.values()) s.dispose();
		sessions.current.clear();
	}, []);

	const readInvite = useCallback((scanned: string) => readGroupInvite(scanned, WMP_GROUP_RELAYS), []);

	const join = useCallback(async (invite: GroupInvite, displayName?: string) => {
		// The relay client loads on the first join, not with the app.
		const { WmpGroupSession } = await import('@/lib/wmp-group/WmpGroupSession');
		const session = await WmpGroupSession.join(invite, {
			pollIntervalMs: WMP_GROUP_POLL_INTERVAL_MS,
			displayName,
			...joinOptions,
		});
		track(session);
		refresh();
		return session.sessionId;
	}, [joinOptions, track, refresh]);

	const send = useCallback(async (groupId: string, text: string, to?: string) => {
		const session = sessions.current.get(groupId);
		if (!session) throw new Error('This group is no longer joined.');
		await session.send(text, to);
	}, []);

	const leave = useCallback(async (groupId: string) => {
		const session = sessions.current.get(groupId);
		if (!session) return;
		sessions.current.delete(groupId);
		joinedAt.current.delete(groupId);
		refresh();
		await session.leave();
	}, [refresh]);

	const value = useMemo(() => ({
		enabled: WMP_GROUPS_ENABLED,
		groups,
		readInvite,
		join,
		send,
		leave,
	}), [groups, readInvite, join, send, leave]);

	return <WmpGroupContext.Provider value={value}>{children}</WmpGroupContext.Provider>;
};

export default WmpGroupContext;