// Copyright 2026 SIROS Foundation. BSD 2-Clause License.

const sessions = new WeakMap<object, { tenant: string; owner: string | null; blocked: Map<string, number> }>();
const retryAfter = 5 * 60_000;
const maxEntries = 64;

/** One transient routing hint per endpoint. Never retain query strings, headers or payloads. */
export function corsMemory(session: object, tenant: string, owner: string | null) {
	let current = sessions.get(session);
	if (!current || current.tenant !== tenant || current.owner !== owner) {
		current = { tenant, owner, blocked: new Map() };
		sessions.set(session, current);
	}
	const { blocked } = current;
	return {
		endpoint(url: URL, method: string, probe?: string) {
			const key = `${method} ${probe ?? ''} ${url.origin}${url.pathname}`;
			return {
				skip: (blocked.get(key) ?? 0) > performance.now(),
				remember() {
					blocked.delete(key);
					if (blocked.size >= maxEntries) blocked.delete(blocked.keys().next().value!);
					blocked.set(key, performance.now() + retryAfter);
				},
			};
		},
	};
}

export function forgetCors(session: object) {
	sessions.delete(session);
}
