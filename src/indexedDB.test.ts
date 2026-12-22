import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { CachedTokenStatusList } from '@sirosfoundation/token-status-list';
import { tokenStatusListStorage } from './indexedDB';

/**
 * localforage talks to IndexedDB, which neither test environment provides, so
 * every createInstance() call hands back the same in-memory stand-in and the
 * tests assert against that.
 */
const instance = vi.hoisted(() => ({
	getItem: vi.fn(),
	iterate: vi.fn(),
}));

vi.mock('localforage', () => ({
	default: { createInstance: () => instance },
}));
vi.mock('./lib/tenant', () => ({ getTenantScopedBasePath: () => '/' }));
vi.mock('./logger', () => ({ logger: { error: vi.fn(), debug: vi.fn() } }));

beforeEach(() => {
	vi.clearAllMocks();
});

describe('tokenStatusListStorage', () => {
	it('maps a missing list to undefined rather than null', async () => {
		instance.getItem.mockResolvedValue(null);

		await expect(tokenStatusListStorage.get('https://a.example/missing'))
			.resolves.toBeUndefined();
	});

	it('collects every stored list', async () => {
		const stored = [list('https://a.example/1'), list('https://a.example/2')];
		instance.iterate.mockImplementation(async (cb: (l: unknown) => void) => {
			stored.forEach(cb);
		});

		await expect(tokenStatusListStorage.getAll()).resolves.toEqual(stored);
	});
});

function list(uri: string): CachedTokenStatusList {
	return {
		uri,
		bits: 1,
		iat: 1,
		exp: 2,
		expiresAt: 3,
		statuses: new Uint8Array([0]),
	} as CachedTokenStatusList;
}
