import React from 'react';
import { act, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import CredentialsContext, { type CredentialsContextValue, type ExtendedVcEntity } from '@/context/CredentialsContext';
import SessionContext, { type SessionContextValue } from '@/context/SessionContext';
import { NativeWrapperProvider } from './NativeWrapperProvider';
import '@/i18n';

afterEach(() => vi.unstubAllGlobals());

it('keeps the picker while loading and registers only paths for the current wallet', async () => {
	const updateAllCredentials = vi.fn();
	vi.stubGlobal('nativeWrapper', { updateAllCredentials, getDcApiLanguage: () => 'sv-SE' });
	const cards = [
		{ credentialId: 1, batchId: 42, data: 'jwt', parsedCredential: {
			metadata: { credential: { vct: 'urn:example:id', name: ([lang]: string[]) => lang.startsWith('sv') ? 'Identitet' : 'Identity' } },
			signedClaims: { address: { city: 'Stockholm' }, iss: 'issuer' },
		} },
		{ credentialId: 2, batchId: 51, data: 'mdoc', parsedCredential: {
			metadata: { credential: { doctype: 'doc.type' } },
			signedClaims: { ns: { family_name: 'Doe' } },
		} },
	] as unknown as ExtendedVcEntity[];
	const wallet = { credentials: cards };
	const session = { isLoggedIn: true, keystore: { getCalculatedWalletState: () => wallet } } as unknown as SessionContextValue;
	const view = (vcEntityList: ExtendedVcEntity[] | null) => (
		<SessionContext.Provider value={session}>
			<CredentialsContext.Provider value={{ vcEntityList } as CredentialsContextValue}>
				<NativeWrapperProvider />
			</CredentialsContext.Provider>
		</SessionContext.Provider>
	);

	const { rerender } = render(view(null));
	await act(async () => rerender(view([])));
	await act(async () => rerender(view([{ ...cards[0], data: 'stale' }])));
	expect(updateAllCredentials).not.toHaveBeenCalled();

	rerender(view(cards));
	await waitFor(() => expect(updateAllCredentials).toHaveBeenCalledOnce());
	const [payload] = updateAllCredentials.mock.calls[0];
	expect(JSON.parse(payload)).toMatchObject([
		{ id: '42', display: { title: 'Identitet', titles: { en: 'Identity' } }, claims: [{ path: 'address', value: null }, { path: 'address.city', value: null }] },
		{ id: '51', fields: [{ namespace: 'ns', identifier: 'family_name', value: null }] },
	]);
	expect(payload).not.toMatch(/Doe|Stockholm/);

	wallet.credentials = [];
	await act(async () => rerender(view([])));
	expect(updateAllCredentials.mock.lastCall[0]).toBe('[]');
});
