import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { CachedTokenStatusList } from '@sirosfoundation/token-status-list';

/**
 * localforage talks to IndexedDB, which neither test environment provides, so
 * every createInstance() call hands back the same in-memory stand-in and the
 * tests assert against that.
 */
const instance = {
	getItem: vi.fn(),
	setItem: vi.fn(),
	removeItem: vi.fn(),
	iterate: vi.fn(),
	clear: vi.fn(),
};

vi.mock('localforage', () => ({
	default: { createInstance: () => instance },
}));
vi.mock('./lib/tenant', () => ({ getTenantScopedBasePath: () => '/' }));
vi.mock('./logger', () => ({ logger: { error: vi.fn(), debug: vi.fn() } }));

const { tokenStatusListStorage, clearTokenStatusLists } = await import('./indexedDB');

const list = (uri: string): CachedTokenStatusList => ({
	uri,
	bits: 1,
	iat: 1,
	exp: 2,
	expiresAt: 3,
	statuses: new Uint8Array([0]),
} as CachedTokenStatusList);

beforeEach(() => {
	vi.clearAllMocks();
});

describe('tokenStatusListStorage', () => {
	it('returns a stored list', async () => {
		instance.getItem.mockResolvedValue(list('https://a.example/1'));

		await expect(tokenStatusListStorage.get('https://a.example/1'))
			.resolves.toMatchObject({ uri: 'https://a.example/1' });
		expect(instance.getItem).toHaveBeenCalledWith('https://a.example/1');
	});

	it('maps a missing list to undefined rather than null', async () => {
		instance.getItem.mockResolvedValue(null);

		await expect(tokenStatusListStorage.get('https://a.example/missing'))
			.resolves.toBeUndefined();
	});

	it('stores a list under its uri', async () => {
		const entry = list('https://a.example/2');
		instance.setItem.mockResolvedValue(entry);

		await tokenStatusListStorage.set('https://a.example/2', entry);

		expect(instance.setItem).toHaveBeenCalledWith('https://a.example/2', entry);
	});

	it('deletes a list', async () => {
		instance.removeItem.mockResolvedValue(undefined);

		await tokenStatusListStorage.delete('https://a.example/3');

		expect(instance.removeItem).toHaveBeenCalledWith('https://a.example/3');
	});

	it('collects every stored list', async () => {
		const stored = [list('https://a.example/1'), list('https://a.example/2')];
		instance.iterate.mockImplementation(async (cb: (l: unknown) => void) => {
			stored.forEach(cb);
		});

		await expect(tokenStatusListStorage.getAll()).resolves.toEqual(stored);
	});

	it('returns an empty array when nothing is stored', async () => {
		instance.iterate.mockImplementation(async () => {});

		await expect(tokenStatusListStorage.getAll()).resolves.toEqual([]);
	});
});

describe('clearTokenStatusLists', () => {
	it('clears the whole store', async () => {
		instance.clear.mockResolvedValue(undefined);

		await clearTokenStatusLists();

		expect(instance.clear).toHaveBeenCalledTimes(1);
	});
});
