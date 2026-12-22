import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import Modal from 'react-modal';
import type { ReviewOption } from '@sirosfoundation/siros-wallet-core';
import i18n from '@/i18n';
import { PresentationOverviewScreen } from './PresentCredentialsFlow';

it('keeps review for a DC API disclosure missing from payment and reconfirms a changed account', async () => {
	await i18n.changeLanguage('en');
	Modal.setAppElement(document.createElement('div'));
	const onAccept = vi.fn();
	const labels = { transaction_title: 'Review', affirmative_action_label: 'Share', denial_action_label: 'Cancel' };
	const field = (label: string, value: string) => ({ id: [label], label, value });
	const account = (credential_id: string, iban: string): ReviewOption => ({
		credential_id, type: 'bank', format: 'dc+sd-jwt', items: [field('IBAN', iban)],
		card: { title: 'Account', icon: { kind: 'wallet', media: 'image/png' } },
	});
	const transaction = {
		type: 'payment', items: [], ui_labels: { ...labels, affirmative_action_label: 'Pay' },
		payment: { counterparty: field('To', 'Bookshop'), amount: field('Total', '€42') },
	};
	const bank = { required: true, multiple: false, selected: [1], options: [account('101', 'NL01'), account('102', 'NL02')], transaction };
	const other = { required: true, multiple: false, selected: [0], options: [account('103', 'NL03')] };
	render(<PresentationOverviewScreen dcApi strongAuthentication onAccept={onAccept} onDecline={vi.fn()} request={{
		verifier: { type: 'origin', id: 'https://shop.example' }, ui_labels: labels, plans: [{ slots: [bank, other] }],
	}} />);
	const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
	expect(screen.getByText('NL02')).toBeTruthy();
	expect(screen.queryByText('NL03')).toBeNull();
	click('Pay');
	expect(screen.getByText('NL03')).toBeTruthy();
	click(/Switch credential/);
	click(/101/);
	expect(screen.getByText('NL01')).toBeTruthy();
	expect(screen.queryByRole('button', { name: 'Share' })).toBeNull();
	expect(onAccept).not.toHaveBeenCalled();
	click('Pay');
	click('Share');
	expect(onAccept).toHaveBeenCalledWith({ plan: 0, slots: [[0], [0]] });
});
