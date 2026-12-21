import React, { useContext } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import SessionContext from './SessionContext';
import { TokenStatusListsContext } from './TokenStatusListsContext';
import { TokenStatusListsContextProvider } from './TokenStatusListsContextProvider';

const lists: any[] = [];
const sources: any[] = [];

vi.mock('@sirosfoundation/token-status-list', () => ({
	TokenStatusLists: class {
		setTokens = vi.fn();
		settled = vi.fn().mockResolvedValue(undefined);
		dispose = vi.fn();
		constructor(public options: any, public source: unknown) { lists.push(this); }
	},
	TokenStatusListsBackendSource: class {
		constructor(public options: any) { sources.push(this); }
	},
}));

const httpClient = { get: vi.fn() };
vi.mock('@/hooks/useHttpClient', () => ({ useHttpClient: () => httpClient }));

vi.mock('@/config', () => ({ BACKEND_URL: 'https://backend.example' }));

const clearTokenStatusLists = vi.fn();
vi.mock('@/indexedDB', () => ({
	clearTokenStatusLists: () => clearTokenStatusLists(),
	tokenStatusListStorage: { get: vi.fn(), set: vi.fn() },
}));

const warn = vi.fn();
const error = vi.fn();
vi.mock('@/logger', () => ({
	logger: { warn: (...a: unknown[]) => warn(...a), error: (...a: unknown[]) => error(...a) },
}));

const ensureBackendToken = vi.fn().mockResolvedValue({ raw: 'token-123' });

let provided: unknown;
const Probe = () => {
	provided = useContext(TokenStatusListsContext);
	return null;
};

const tree = (isLoggedIn: boolean, authTokens: unknown = { ensureBackendToken }) => (
	<SessionContext.Provider value={{ isLoggedIn, authTokens } as any}>
		<TokenStatusListsContextProvider><Probe /></TokenStatusListsContextProvider>
	</SessionContext.Provider>
);

beforeEach(() => {
	vi.clearAllMocks();
	lists.length = 0;
	sources.length = 0;
	clearTokenStatusLists.mockResolvedValue(undefined);
	ensureBackendToken.mockResolvedValue({ raw: 'token-123' });
});

describe('TokenStatusListsContextProvider', () => {
	it('provides a status-list checker', () => {
		render(tree(true));

		expect(lists).toHaveLength(1);
		expect(provided).toBe(lists[0]);
	});

	it('points the backend source at the configured backend', () => {
		render(tree(true));

		expect(sources[0].options.backendUrl).toBe('https://backend.example');
		expect(sources[0].options.httpClient).toBe(httpClient);
	});

	it('hands the backend source a fresh auth token', async () => {
		render(tree(true));

		await expect(sources[0].options.getAuthToken()).resolves.toBe('token-123');
		expect(ensureBackendToken).toHaveBeenCalled();
	});

	it('refreshes lists on expiry and persists them', () => {
		render(tree(true));

		expect(lists[0].options.refreshListOnExpiry).toBe(true);
		expect(lists[0].options.storage).toBeDefined();
	});

	it('logs a failed check rather than throwing', () => {
		render(tree(true));

		lists[0].options.onError(new Error('boom'));

		expect(warn).toHaveBeenCalledWith('Token status list check failed', expect.any(Error));
	});

	it('disposes the checker on unmount', () => {
		render(tree(true)).unmount();

		expect(lists[0].dispose).toHaveBeenCalledTimes(1);
	});

	it('keeps the cached lists while logged in', () => {
		render(tree(true));

		expect(lists[0].setTokens).not.toHaveBeenCalled();
		expect(clearTokenStatusLists).not.toHaveBeenCalled();
	});

	it('drops the cached lists once logged out', async () => {
		render(tree(false));

		expect(lists[0].setTokens).toHaveBeenCalledWith(new Map());
		await waitFor(() => expect(clearTokenStatusLists).toHaveBeenCalledTimes(1));
		expect(lists[0].settled).toHaveBeenCalled();
	});

	it('clears the cache when the session ends', async () => {
		const { rerender } = render(tree(true));

		rerender(tree(false));

		await waitFor(() => expect(clearTokenStatusLists).toHaveBeenCalledTimes(1));
	});

	it('logs a failure to clear the cache', async () => {
		clearTokenStatusLists.mockRejectedValue(new Error('indexeddb gone'));
		render(tree(false));

		await waitFor(() =>
			expect(error).toHaveBeenCalledWith(
				'Failed to clear token status lists', expect.any(Error),
			));
	});

	it('rebuilds the checker when the auth tokens change', () => {
		const { rerender } = render(tree(true));

		rerender(tree(true, { ensureBackendToken: vi.fn() }));

		expect(lists).toHaveLength(2);
		expect(lists[0].dispose).toHaveBeenCalledTimes(1);
	});
});
