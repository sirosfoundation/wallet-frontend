import React from 'react';
import { act, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import CredentialsContext, { type CredentialsContextValue, type ExtendedVcEntity } from '@/context/CredentialsContext';
import SessionContext, { type SessionContextValue } from '@/context/SessionContext';
import { createDeferred } from '@/lib/utils/createDeferred';
import { NativeWrapperProvider } from './NativeWrapperProvider';

vi.mock('@/config', () => ({ OPENID4VCI_REDIRECT_URI: 'https://wallet.example/cb' }));
vi.mock('@/logger', () => ({ logger: { warn: vi.fn() } }));

const updateAllCredentials = vi.fn();

function card(data: string, name = async () => 'ID card') {
	return {
		credentialId: 7, batchId: 42, instanceId: 0, kid: 'key', data,
		parsedCredential: {
			metadata: { credential: { vct: 'urn:example:id', name } },
			signedClaims: { given_name: data },
		},
	} as unknown as ExtendedVcEntity;
}

function provider(stored: ExtendedVcEntity[] | null, vcEntityList: ExtendedVcEntity[] | null) {
	const wallet = stored && { credentials: stored };
	const session = {
		isLoggedIn: !!wallet,
		keystore: { isOpen: () => !!wallet, getCalculatedWalletState: () => wallet },
	} as unknown as SessionContextValue;
	return (
		<SessionContext.Provider value={session}>
			<CredentialsContext.Provider value={{ vcEntityList } as CredentialsContextValue}>
				<NativeWrapperProvider />
			</CredentialsContext.Provider>
		</SessionContext.Provider>
	);
}

describe('NativeWrapperProvider', () => {
	beforeEach(() => {
		updateAllCredentials.mockReset();
		vi.stubGlobal('nativeWrapper', { updateAllCredentials });
	});

	afterEach(() => vi.unstubAllGlobals());

	it('keeps the picker while locked or loading, then registers and removes the last card', async () => {
		const cards = [card('Alice')];
		const { rerender } = render(provider(null, null));
		await expect(window.nativeWrapper.isKeystoreOpen()).resolves.toBe(false);
		rerender(provider(cards, null));
		rerender(provider(cards, []));
		await expect(window.nativeWrapper.isKeystoreOpen()).resolves.toBe(true);
		expect(updateAllCredentials).not.toHaveBeenCalled();

		rerender(provider(cards, cards));
		await waitFor(() => expect(updateAllCredentials).toHaveBeenCalledTimes(1));
		const [payload, callback] = updateAllCredentials.mock.calls[0];
		expect(callback).toBe('https://wallet.example/cb');
		expect(JSON.parse(payload)).toMatchObject([{ id: '42', format: 'sd-jwt' }]);
		expect(payload).not.toContain('Alice');

		rerender(provider([], []));
		await waitFor(() => expect(updateAllCredentials).toHaveBeenLastCalledWith('[]', callback));
	});

	it('discards late results and stale parsed cards when account IDs overlap', async () => {
		const delayed = createDeferred<string>();
		const previous = [card('Alice', () => delayed.promise)];
		const current = [card('Bob', async () => 'New card')];
		const { rerender } = render(provider(previous, previous));
		rerender(provider(current, previous));
		await act(async () => delayed.resolve('Old card'));
		expect(updateAllCredentials).not.toHaveBeenCalled();

		rerender(provider(current, current));
		await waitFor(() => expect(updateAllCredentials).toHaveBeenCalledTimes(1));
		expect(updateAllCredentials.mock.calls[0][0]).toContain('New card');
	});

	it('skips picker preparation for SDKs without the legacy bridge', () => {
		vi.stubGlobal('nativeWrapper', {});
		const name = vi.fn().mockResolvedValue('Name');
		const cards = [card('Alice', name)];
		render(provider(cards, cards));
		expect(name).not.toHaveBeenCalled();
	});
});
