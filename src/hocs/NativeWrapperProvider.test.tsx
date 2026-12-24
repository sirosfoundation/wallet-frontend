import React from 'react';
import { act, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import CredentialsContext, { type CredentialsContextValue, type ExtendedVcEntity } from '@/context/CredentialsContext';
import SessionContext, { type SessionContextValue } from '@/context/SessionContext';
import { NativeWrapperProvider } from './NativeWrapperProvider';
import { WalletCoreContext } from '@/context/WalletCoreContext';
import type { WalletCore } from '@/lib/wallet-core/WalletCore';
import '@/i18n';

afterEach(() => vi.unstubAllGlobals());

it('keeps the picker while loading and registers usable copies without values or ambiguous selections', async () => {
	const updateAllCredentials = vi.fn();
	vi.stubGlobal('nativeWrapper', { updateAllCredentials, getDcApiLanguage: () => 'sv-SE' });
	const cards = [
		{ credentialId: 1, batchId: 42, instances: [{ credentialId: 1 }], data: 'jwt', parsedCredential: {
			metadata: { credential: { vct: 'urn:example:id',
				TypeMetadata: { claims: [{ path: ['given_name'], display: [{ locale: 'sv', label: 'Förnamn' }] }] },
				name: ([lang]: string[]) => lang.startsWith('sv') ? 'Identitet' : 'Identity' } },
			signedClaims: { address: { city: 'Stockholm' }, iss: 'issuer' },
		} },
		{ credentialId: 2, batchId: 51, instances: [2, 3, 4].map(credentialId => ({ credentialId })), data: 'mdoc', parsedCredential: {
			metadata: { credential: { doctype: 'eu.europa.ec.eudi.nym_auth.1' } },
			signedClaims: {},
		} },
	] as unknown as ExtendedVcEntity[];
	const wallet = { credentials: [...cards, { ...cards[1], credentialId: 3 }, { ...cards[1], credentialId: 4 }] };
	const common = { titles: {}, subtitles: {}, ordinary: true, systems: [], claimLabels: {} };
	const core = { picker: async () => new Map([
		['1', { ...common, type: 'urn:example:id', claimLabels: { '["given_name"]': { en: 'Given name' } } }],
		['3', { ...common, type: 'eu.europa.ec.eudi.nym_auth.1', ordinary: false, systems: ['installed'] }],
	]) } as unknown as WalletCore;
	const session = { isLoggedIn: true, keystore: { getCalculatedWalletState: () => wallet } } as unknown as SessionContextValue;
	const view = (vcEntityList: ExtendedVcEntity[] | null) => (
		<SessionContext.Provider value={session}>
			<CredentialsContext.Provider value={{ vcEntityList } as CredentialsContextValue}>
				<WalletCoreContext.Provider value={core}><NativeWrapperProvider /></WalletCoreContext.Provider>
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
		{ id: '42', credentialId: '1', verifiableCredentialType: 'urn:example:id', display: { title: 'Identitet', titles: { en: 'Identity' }, claimLabels: { '["given_name"]': { sv: 'Förnamn', en: 'Given name' } } } },
		{ id: '51', docType: 'eu.europa.ec.eudi.nym_auth.1', display: { titles: { sv: 'Verifierbart intyg' } } },
	]);
	expect(JSON.parse(payload)[1]).not.toHaveProperty('credentialId');
	expect(payload).not.toMatch(/claims|fields|address|city|Stockholm/);

	wallet.credentials = [];
	await act(async () => rerender(view([])));
	expect(updateAllCredentials.mock.lastCall[0]).toBe('[]');
});
