import type { SavedGroupSession } from './WmpGroupSession';

/**
 * The memberships kept across a page reload (a login at an issuer, a
 * verifier's redirect): sessionStorage, so they belong to this tab and end
 * with it, and they are cleared on logout. Each entry holds a single-use
 * resumption token for its relay session.
 */
const KEY = 'wmpGroups:v1';

export function loadSavedGroups(): SavedGroupSession[] {
	try {
		const raw = window.sessionStorage.getItem(KEY);
		const parsed = raw ? JSON.parse(raw) : [];
		return Array.isArray(parsed) ? parsed.filter((s) => s && typeof s.sessionId === 'string' && typeof s.resumptionToken === 'string') : [];
	} catch {
		return [];
	}
}

export function saveGroups(saved: SavedGroupSession[]): void {
	try {
		if (saved.length === 0) window.sessionStorage.removeItem(KEY);
		else window.sessionStorage.setItem(KEY, JSON.stringify(saved));
	} catch {
		// Storage unavailable or full: the memberships still work until the next reload.
	}
}

export function clearSavedGroups(): void {
	try {
		window.sessionStorage.removeItem(KEY);
	} catch {
		// Nothing to clear.
	}
}