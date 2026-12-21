import React from 'react';
import { fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { expect, it, vi } from 'vitest';
import i18n from '@/i18n';
import CredentialsContext from '@/context/CredentialsContext';
import useFetchPresentations from '@/hooks/useFetchPresentations';
import { proofReview } from '../flows/PresentCredentialsFlow/proofReview';
import HistoryList from './HistoryList';

vi.mock('../Popups/PopupLayout', () => ({ default: ({ isOpen, children }) => isOpen ? children : null }));
vi.mock('../Credentials/CredentialInfo', () => ({ default: () => 'Credential details' }));
vi.mock('../Credentials/CredentialImage', () => ({ default: () => 'Credential image' }));

it('opens the selected proof receipt from a credential history without parsing it as a credential', async () => {
	await i18n.changeLanguage('en');
	const recipient = 'x509_san_dns:shop.example';
	const proof = proofReview({ _req: [{ fn_id: 'age_check', params: { range: '18+' } }] }, recipient);
	const base = { presentationTimestampSeconds: 10000, usedCredentialIds: [9] };
	const keystore = {
		getAllPresentations: () => [
			{ ...base, transactionId: 1, audience: 'other.example', data: '{"kind":"other"}' },
			{ ...base, transactionId: 2, audience: recipient, data: JSON.stringify({ kind: 'zkp_req', proof }) },
			{ ...base, transactionId: 3, audience: 'broken.example', data: '{"kind":"zkp_req","proof":"unreadable"}' },
		],
		getAllCredentials: () => [{ batchId: 7, credentialId: 9 }],
	};
	const parseCredential = vi.fn();
	const verify = vi.fn().mockResolvedValue({ success: true });
	const credentialEngine = Promise.resolve({ credentialVerifyingEngine: { verify } });
	const { result } = renderHook(() => useFetchPresentations(keystore, '7'), {
		wrapper: ({ children }) => (
			<CredentialsContext.Provider value={{ parseCredential, credentialEngine } as never}>
				{children}
			</CredentialsContext.Provider>
		),
	});
	await waitFor(() => expect(Object.keys(result.current)).toHaveLength(3));
	expect(parseCredential).toHaveBeenCalledOnce();
	expect(verify).toHaveBeenCalledExactlyOnceWith({ rawCredential: '{"kind":"other"}', opts: {} });

	render(<MemoryRouter><HistoryList batchId="7" history={result.current} /></MemoryRouter>);
	fireEvent.click(screen.getByText('shop.example'));
	expect(screen.getByText(/at least 18 years/)).toBeTruthy();
	expect(screen.getByText('shop.example', { selector: 'bdi' })).toBeTruthy();
	expect(screen.queryByText(/Credential (details|image)/)).toBeNull();
	fireEvent.click(screen.getByText('broken.example'));
	expect(screen.getByText('Proof details are unavailable.')).toBeTruthy();
	expect(screen.queryByText(/unreadable/)).toBeNull();
});
