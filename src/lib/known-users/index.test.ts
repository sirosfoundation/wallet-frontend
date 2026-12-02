import { describe, it, expect } from 'vitest';
import {
	allKnownUsers,
	clearAllKnownUsers,
	deleteKnownUser,
	getKnownUser,
	updateKnownUser,
	writeKnownUser,
} from './index';
import type { KnownUser } from './resources';

const KEY_PREFIX = 'known_accounts_v1:';

describe('known accounts', () => {
	describe('writeKnownUser and getKnownUser', () => {
		it('reads back what was written, bytes included', () => {
			const storage = memoryStorage();
			const alice = account('alice');

			writeKnownUser(storage, alice);

			expect(getKnownUser(storage, 'alice')).toEqual(alice);
		});

		it('keeps accounts apart', () => {
			const storage = memoryStorage();

			writeKnownUser(storage, account('alice', { displayName: 'Alice' }));
			writeKnownUser(storage, account('bob', { displayName: 'Bob' }));

			expect(getKnownUser(storage, 'alice')?.displayName).toBe('Alice');
			expect(getKnownUser(storage, 'bob')?.displayName).toBe('Bob');
		});

		it('replaces an earlier write for the same account', () => {
			const storage = memoryStorage();

			writeKnownUser(storage, account('alice', { displayName: 'Old' }));
			writeKnownUser(storage, account('alice', { displayName: 'New' }));

			expect(getKnownUser(storage, 'alice')?.displayName).toBe('New');
			expect(allKnownUsers(storage)).toHaveLength(1);
		});

		it('keeps optional fields optional', () => {
			const storage = memoryStorage();
			const minimal = account('alice', {
				tenant: undefined,
				headHash: undefined,
			});

			writeKnownUser(storage, minimal);

			expect(getKnownUser(storage, 'alice')).toEqual(minimal);
		});
	});

	describe('getKnownUser', () => {
		it('returns null for an unknown account', () => {
			expect(getKnownUser(memoryStorage(), 'alice')).toBeNull();
		});

		it('returns null for an entry that is not JSON', () => {
			const storage = memoryStorage({ [`${KEY_PREFIX}alice`]: 'not json' });

			expect(getKnownUser(storage, 'alice')).toBeNull();
		});

		it('returns null for an entry that does not match the schema', () => {
			const storage = memoryStorage({
				[`${KEY_PREFIX}alice`]: JSON.stringify({ userId: 'alice' }),
			});

			expect(getKnownUser(storage, 'alice')).toBeNull();
		});
	});

	describe('allKnownUsers', () => {
		it('returns nothing for empty storage', () => {
			expect(allKnownUsers(memoryStorage())).toEqual([]);
		});

		it('returns every account', () => {
			const storage = memoryStorage();
			writeKnownUser(storage, account('alice'));
			writeKnownUser(storage, account('bob'));

			const userIds = allKnownUsers(storage).map((a) => a.userId);

			expect(userIds.sort()).toEqual(['alice', 'bob']);
		});

		it('ignores entries that are not accounts', () => {
			const storage = memoryStorage({ other: 'value', known_accounts: 'x' });
			writeKnownUser(storage, account('alice'));

			expect(allKnownUsers(storage).map((a) => a.userId)).toEqual(['alice']);
		});

		it('skips a broken account but still returns the others', () => {
			const storage = memoryStorage({ [`${KEY_PREFIX}broken`]: 'not json' });
			writeKnownUser(storage, account('alice'));

			expect(allKnownUsers(storage).map((a) => a.userId)).toEqual(['alice']);
		});
	});

	describe('updateKnownUser', () => {
		it('changes the given fields and keeps the rest', () => {
			const storage = memoryStorage();
			const alice = account('alice');
			const headHash = new Uint8Array(32).fill(9);
			writeKnownUser(storage, alice);

			const updated = updateKnownUser(storage, 'alice', (a) => ({ ...a, headHash }));

			expect(updated).toBe(true);
			expect(getKnownUser(storage, 'alice')).toEqual({ ...alice, headHash });
		});

		it('creates nothing for an unknown account', () => {
			const storage = memoryStorage();

			const updated = updateKnownUser(storage, 'alice', (a) => a);

			expect(updated).toBe(false);
			expect(storage.length).toBe(0);
		});

		it('leaves a broken entry as it is', () => {
			const storage = memoryStorage({ [`${KEY_PREFIX}alice`]: 'not json' });

			const updated = updateKnownUser(storage, 'alice', (a) => a);

			expect(updated).toBe(false);
			expect(storage.getItem(`${KEY_PREFIX}alice`)).toBe('not json');
		});

		it('leaves other accounts alone', () => {
			const storage = memoryStorage();
			const bob = account('bob');
			writeKnownUser(storage, account('alice'));
			writeKnownUser(storage, bob);

			updateKnownUser(storage, 'alice', (a) => ({ ...a, displayName: 'Alice' }));

			expect(getKnownUser(storage, 'bob')).toEqual(bob);
		});
	});

	describe('deleteKnownUser', () => {
		it('removes only the given account', () => {
			const storage = memoryStorage();
			writeKnownUser(storage, account('alice'));
			writeKnownUser(storage, account('bob'));

			deleteKnownUser(storage, 'alice');

			expect(getKnownUser(storage, 'alice')).toBeNull();
			expect(getKnownUser(storage, 'bob')).not.toBeNull();
		});

		it('does nothing for an unknown account', () => {
			const storage = memoryStorage();
			writeKnownUser(storage, account('alice'));

			deleteKnownUser(storage, 'bob');

			expect(allKnownUsers(storage)).toHaveLength(1);
		});
	});

	describe('clearAllKnownUsers', () => {
		it('removes every account', () => {
			const storage = memoryStorage();
			writeKnownUser(storage, account('alice'));
			writeKnownUser(storage, account('bob'));
			writeKnownUser(storage, account('carol'));

			clearAllKnownUsers(storage);

			expect(allKnownUsers(storage)).toEqual([]);
		});

		it('leaves other entries alone', () => {
			const storage = memoryStorage({ other: 'value' });
			writeKnownUser(storage, account('alice'));

			clearAllKnownUsers(storage);

			expect(storage.getItem('other')).toBe('value');
			expect(storage.length).toBe(1);
		});
	});
});

function account(
	userId: string,
	overrides: Partial<KnownUser> = {},
): KnownUser {
	return {
		userId,
		userHandle: new TextEncoder().encode(userId),
		displayName: userId,
		tenant: { id: 'default', displayName: 'Default' },
		passkeys: [
			{
				credentialId: new Uint8Array([1, 2, 3]),
				prfInput: new Uint8Array([4, 5, 6]),
			},
		],
		headHash: new Uint8Array(32).fill(7),
		...overrides,
	};
}

function memoryStorage(entries: Record<string, string> = {}): Storage {
	const items = new Map(Object.entries(entries));

	return {
		get length() {
			return items.size;
		},
		key: (index) => [...items.keys()][index] ?? null,
		getItem: (key) => items.get(key) ?? null,
		setItem: (key, value) => {
			items.set(key, String(value));
		},
		removeItem: (key) => {
			items.delete(key);
		},
		clear: () => {
			items.clear();
		},
	};
}
