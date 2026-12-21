import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import i18n from '@/i18n';
import SessionContext from '@/context/SessionContext';
import { PresentCredentialsFlow } from './PresentCredentialsFlow';
import { proofReview } from './proofReview';
import { resolveCredentialPresentationRequest } from './utils';

vi.mock('@/components/Layout/Header', () => ({ default: () => null }));

const age = { fn_id: 'age_check', params: { range: '16+' } };
const pseudonym = { fn_id: 'pseudonym', return: 'nym', params: { config: 'known-offender-matching-ssc' } };
const recipient = 'x509_san_dns:shop.example';

it('shows the signed recipient and the age requirement without reading credential values', async () => {
	await i18n.changeLanguage('en');
	const query = { id: 'proof', format: 'zkp_req', _req: [age] };
	const proof = proofReview(query, recipient);
	const request = await resolveCredentialPresentationRequest(
		{ name: 'Shop', domain: 'shop.example' } as never,
		{ credentials: [query] } as never,
		new Map([[query.id, { credentials: [9], requestedFields: [{ path: ['birth_date'] }], proof }]]),
		[{
			batchId: 9,
			parsedCredential: {
				metadata: {
					credential: { name: () => 'My ID', rendering: () => ({ backgroundColor: '#116644' }) },
					issuer: { name: 'Example issuer' },
				},
				get signedClaims() { throw new Error('proof review must not inspect personal claims'); },
			},
		}] as never,
		['en'],
	);
	expect(request.queries[0].matches[0].fields).toEqual([]);
	const onAccept = vi.fn();
	const view = { status: 'request' as const, request, onAccept, onDecline: vi.fn() };
	const layout = () => (
		<SessionContext.Provider value={{ api: { getSession: () => ({}) } } as never}>
			<PresentCredentialsFlow view={view} />
		</SessionContext.Provider>
	);
	const { rerender } = render(layout());
	expect(screen.getByText('My ID')).toBeTruthy();
	expect(screen.getByText('shop.example', { selector: 'bdi' })).toBeTruthy();
	expect(screen.getByText(/at least 16 years/)).toBeTruthy();
	expect(screen.queryByText(/pseudonym/)).toBeNull();
	fireEvent.click(screen.getByRole('button', { name: 'Send proof' }));
	expect(onAccept).toHaveBeenCalledWith([{ queryId: 'proof', batchId: 9 }]);

	request.queries[0].proof = proofReview({ _req: [pseudonym], _req_sets: [[0]] }, recipient);
	rerender(layout());
	expect(screen.getByText(/same pseudonym on future visits/)).toBeTruthy();
	expect(screen.queryByText(/at least 16 years/)).toBeNull();
	fireEvent.click(screen.getByRole('button', { name: 'Decline' }));
	expect(view.onDecline).toHaveBeenCalledOnce();
	expect(onAccept).toHaveBeenCalledOnce();
});

it('refuses to describe an ambiguous, unsupported or unidentified proof', () => {
	expect(proofReview({ _req: [age, pseudonym], _req_sets: [[0], [1]] }, recipient)).toBeUndefined();
	expect(proofReview({ _req: [age, pseudonym], _req_sets: [[1]] }, recipient)).toBeUndefined();
	expect(proofReview({ _req: [age, { fn_id: 'unknown' }] }, recipient)).toBeUndefined();
	expect(proofReview({ _req: [age] }, '')).toBeUndefined();
});
