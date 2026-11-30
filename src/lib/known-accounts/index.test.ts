import { describe, it, expect } from 'vitest';
import {
	allKnownAccounts,
	clearAllKnownAccounts,
	deleteKnownAccount,
	getKnownAccount,
	updateKnownAccount,
	writeKnownAccount,
} from './index';
import type { KnownAccount } from './resources';

const KEY_PREFIX = 'known_accounts_v1:';

describe('known accounts', () => {
	describe('writeKnownAccount and getKnownAccount', () => {
		it('reads back what was written, bytes included', () => {
			const storage = memoryStorage();
			const alice = account('alice');

			writeKnownAccount(storage, alice);

			expect(getKnownAccount(storage, 'alice')).toEqual(alice);
		});

		it('keeps accounts apart', () => {
			const storage = memoryStorage();

			writeKnownAccount(storage, account('alice', { displayName: 'Alice' }));
			writeKnownAccount(storage, account('bob', { displayName: 'Bob' }));

			expect(getKnownAccount(storage, 'alice')?.displayName).toBe('Alice');
			expect(getKnownAccount(storage, 'bob')?.displayName).toBe('Bob');
		});

		it('replaces an earlier write for the same account', () => {
			const storage = memoryStorage();

			writeKnownAccount(storage, account('alice', { displayName: 'Old' }));
			writeKnownAccount(storage, account('alice', { displayName: 'New' }));

			expect(getKnownAccount(storage, 'alice')?.displayName).toBe('New');
			expect(allKnownAccounts(storage)).toHaveLength(1);
		});

		it('keeps optional fields optional', () => {
			const storage = memoryStorage();
			const minimal = account('alice', {
				tenant: undefined,
				headHash: undefined,
			});

			writeKnownAccount(storage, minimal);

			expect(getKnownAccount(storage, 'alice')).toEqual(minimal);
		});
	});

	describe('getKnownAccount', () => {
		it('returns null for an unknown account', () => {
			expect(getKnownAccount(memoryStorage(), 'alice')).toBeNull();
		});

		it('returns null for an entry that is not JSON', () => {
			const storage = memoryStorage({ [`${KEY_PREFIX}alice`]: 'not json' });

			expect(getKnownAccount(storage, 'alice')).toBeNull();
		});

		it('returns null for an entry that does not match the schema', () => {
			const storage = memoryStorage({
				[`${KEY_PREFIX}alice`]: JSON.stringify({ userId: 'alice' }),
			});

			expect(getKnownAccount(storage, 'alice')).toBeNull();
		});
	});

	describe('allKnownAccounts', () => {
		it('returns nothing for empty storage', () => {
			expect(allKnownAccounts(memoryStorage())).toEqual([]);
		});

		it('returns every account', () => {
			const storage = memoryStorage();
			writeKnownAccount(storage, account('alice'));
			writeKnownAccount(storage, account('bob'));

			const userIds = allKnownAccounts(storage).map((a) => a.userId);

			expect(userIds.sort()).toEqual(['alice', 'bob']);
		});

		it('ignores entries that are not accounts', () => {
			const storage = memoryStorage({ other: 'value', known_accounts: 'x' });
			writeKnownAccount(storage, account('alice'));

			expect(allKnownAccounts(storage).map((a) => a.userId)).toEqual(['alice']);
		});

		it('skips a broken account but still returns the others', () => {
			const storage = memoryStorage({ [`${KEY_PREFIX}broken`]: 'not json' });
			writeKnownAccount(storage, account('alice'));

			expect(allKnownAccounts(storage).map((a) => a.userId)).toEqual(['alice']);
		});
	});

	describe('updateKnownAccount', () => {
		it('changes the given fields and keeps the rest', () => {
			const storage = memoryStorage();
			const alice = account('alice');
			const headHash = new Uint8Array(32).fill(9);
			writeKnownAccount(storage, alice);

			const updated = updateKnownAccount(storage, 'alice', (a) => ({ ...a, headHash }));

			expect(updated).toBe(true);
			expect(getKnownAccount(storage, 'alice')).toEqual({ ...alice, headHash });
		});

		it('creates nothing for an unknown account', () => {
			const storage = memoryStorage();

			const updated = updateKnownAccount(storage, 'alice', (a) => a);

			expect(updated).toBe(false);
			expect(storage.length).toBe(0);
		});

		it('leaves a broken entry as it is', () => {
			const storage = memoryStorage({ [`${KEY_PREFIX}alice`]: 'not json' });

			const updated = updateKnownAccount(storage, 'alice', (a) => a);

			expect(updated).toBe(false);
			expect(storage.getItem(`${KEY_PREFIX}alice`)).toBe('not json');
		});

		it('leaves other accounts alone', () => {
			const storage = memoryStorage();
			const bob = account('bob');
			writeKnownAccount(storage, account('alice'));
			writeKnownAccount(storage, bob);

			updateKnownAccount(storage, 'alice', (a) => ({ ...a, displayName: 'Alice' }));

			expect(getKnownAccount(storage, 'bob')).toEqual(bob);
		});
	});

	describe('deleteKnownAccount', () => {
		it('removes only the given account', () => {
			const storage = memoryStorage();
			writeKnownAccount(storage, account('alice'));
			writeKnownAccount(storage, account('bob'));

			deleteKnownAccount(storage, 'alice');

			expect(getKnownAccount(storage, 'alice')).toBeNull();
			expect(getKnownAccount(storage, 'bob')).not.toBeNull();
		});

		it('does nothing for an unknown account', () => {
			const storage = memoryStorage();
			writeKnownAccount(storage, account('alice'));

			deleteKnownAccount(storage, 'bob');

			expect(allKnownAccounts(storage)).toHaveLength(1);
		});
	});

	describe('clearAllKnownAccounts', () => {
		it('removes every account', () => {
			const storage = memoryStorage();
			writeKnownAccount(storage, account('alice'));
			writeKnownAccount(storage, account('bob'));
			writeKnownAccount(storage, account('carol'));

			clearAllKnownAccounts(storage);

			expect(allKnownAccounts(storage)).toEqual([]);
		});

		it('leaves other entries alone', () => {
			const storage = memoryStorage({ other: 'value' });
			writeKnownAccount(storage, account('alice'));

			clearAllKnownAccounts(storage);

			expect(storage.getItem('other')).toBe('value');
			expect(storage.length).toBe(1);
		});
	});
});

function account(
	userId: string,
	overrides: Partial<KnownAccount> = {},
): KnownAccount {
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
