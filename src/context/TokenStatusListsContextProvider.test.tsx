import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, waitFor, act } from '@testing-library/react';
import SessionContext from './SessionContext';
import { TokenStatusListsContextProvider } from './TokenStatusListsContextProvider';

const lists: any[] = [];
const sources: any[] = [];
const settled = vi.fn();

vi.mock('@sirosfoundation/token-status-list', () => ({
	TokenStatusLists: class {
		setTokens = vi.fn();
		settled = () => settled();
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

const error = vi.fn();
vi.mock('@/logger', () => ({
	logger: { warn: vi.fn(), error: (...a: unknown[]) => error(...a) },
}));

const ensureBackendToken = vi.fn().mockResolvedValue({ raw: 'token-123' });

beforeEach(() => {
	vi.clearAllMocks();
	lists.length = 0;
	sources.length = 0;
	settled.mockResolvedValue(undefined);
	clearTokenStatusLists.mockResolvedValue(undefined);
	ensureBackendToken.mockResolvedValue({ raw: 'token-123' });
});

describe('TokenStatusListsContextProvider', () => {
	it('hands the backend source a fresh auth token', async () => {
		render(tree(true));

		await expect(sources[0].options.getAuthToken()).resolves.toBe('token-123');
		expect(ensureBackendToken).toHaveBeenCalledTimes(1);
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
		expect(settled).toHaveBeenCalledTimes(1);
	});

	it('clears the cache only once pending checks have settled', async () => {
		let settle!: () => void;
		settled.mockReturnValue(new Promise<void>((resolve) => { settle = resolve; }));
		render(tree(false));

		await act(async () => {});
		expect(clearTokenStatusLists).not.toHaveBeenCalled();

		settle();
		await waitFor(() => expect(clearTokenStatusLists).toHaveBeenCalledTimes(1));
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

function tree(isLoggedIn: boolean, authTokens: unknown = { ensureBackendToken }) {
	return (
		<SessionContext.Provider value={{ isLoggedIn, authTokens } as any}>
			<TokenStatusListsContextProvider />
		</SessionContext.Provider>
	);
}
