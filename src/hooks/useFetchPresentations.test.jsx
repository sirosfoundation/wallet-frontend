import React from 'react';
import { renderHook, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import CredentialsContext from '@/context/CredentialsContext';
import useFetchPresentations from './useFetchPresentations';

vi.mock('wallet-common', () => ({
	CredentialVerificationError: { ExpiredCredential: 'expired' },
}));
vi.mock('@/logger', () => ({ logger: { error: vi.fn() } }));

function history(rows, batchId = null) {
	const keystore = {
		getAllPresentations: async () => rows,
		getAllCredentials: vi.fn().mockResolvedValue([
			{ credentialId: 7, batchId: 1, data: 'full credential' },
		]),
	};
	const verify = vi.fn().mockResolvedValue({ success: true });
	const parseCredential = vi.fn(async ({ data }) =>
		data === 'disclosed' ? { title: 'Identity' } : null,
	);
	const value = {
		parseCredential,
		credentialEngine: Promise.resolve({ credentialVerifyingEngine: { verify } }),
	};
	const { result } = renderHook(() => useFetchPresentations(keystore, batchId), {
		wrapper: ({ children }) => (
			<CredentialsContext.Provider value={value}>
				{children}
			</CredentialsContext.Provider>
		),
	});
	return { result, keystore, verify, parseCredential };
}

it('reads a usage-only transaction without loading wallet credentials', async () => {
	const entry = { transactionId: 4, usedCredentialIds: [7], data: '' };
	const { result, keystore, parseCredential } = history([entry]);
	await waitFor(() => expect(result.current[4]).toEqual([{ presentation: entry }]));
	expect(keystore.getAllCredentials).not.toHaveBeenCalled();
	expect(parseCredential).not.toHaveBeenCalled();
});

it('keeps all copies of a matching transaction and only parses recorded data', async () => {
	const rows = [
		{ transactionId: 4, usedCredentialIds: [7], data: '' },
		{ transactionId: 4, usedCredentialIds: [8], data: '' },
		{ transactionId: 5, usedCredentialIds: [7], data: 'disclosed' },
		{ transactionId: 6, usedCredentialIds: [7], data: 'unreadable' },
		{ transactionId: 7, usedCredentialIds: [8], data: 'excluded' },
	];
	const { result, verify, parseCredential } = history(rows, '1');
	await waitFor(() => expect(result.current[4]).toHaveLength(2));
	expect(result.current[5][0].parsedCredential).toEqual({ title: 'Identity' });
	expect(result.current[6]).toEqual([{ presentation: rows[3] }]);
	expect(result.current[7]).toBeUndefined();
	expect(parseCredential.mock.calls.map(([entry]) => entry.data))
		.toEqual(['disclosed', 'unreadable']);
	expect(verify).toHaveBeenCalledOnce();
	expect(verify).toHaveBeenCalledWith({ rawCredential: 'disclosed', opts: {} });
});
