import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import Modal from 'react-modal';
import type { ReviewOption } from '@sirosfoundation/siros-wallet-core';
import i18n from '@/i18n';
import { PresentationOverviewScreen } from './PresentCredentialsFlow';

it('shows all DC API disclosures alongside payment and approves only the visible account', async () => {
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
	const bank = { required: true, multiple: false, selected: [0], options: [account('101', 'NL01'), account('102', 'NL02')], transaction };
	const other = { required: true, multiple: false, selected: [0], options: [account('103', 'NL03')] };
	render(<PresentationOverviewScreen dcApi strongAuthentication onAccept={onAccept} onDecline={vi.fn()} request={{
		verifier: { type: 'origin', id: 'https://shop.example' }, ui_labels: labels, plans: [{ slots: [other, bank] }],
	}} />);
	const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
	const payment = within(screen.getByText('Bookshop').closest('section')!);
	expect(payment.getByText('NL01')).toBeTruthy();
	expect(payment.queryByText('NL03')).toBeNull();
	expect(screen.getByText('NL03')).toBeTruthy();
	click(/Switch credential/);
	click(/102/);
	expect(payment.getByText('NL02')).toBeTruthy();
	expect(screen.getByText('NL03')).toBeTruthy();
	expect(onAccept).not.toHaveBeenCalled();
	click('Pay · Share');
	expect(onAccept).toHaveBeenCalledWith({ plan: 0, slots: [[0], [1]] });
});
