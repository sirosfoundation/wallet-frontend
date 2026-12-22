import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import Modal from 'react-modal';
import type { ReviewOption } from '@sirosfoundation/siros-wallet-core';
import i18n from '@/i18n';
import { PresentationOverviewScreen } from './PresentCredentialsFlow';

it('requires confirmation again when switching to another account before sharing', async () => {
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
	render(<PresentationOverviewScreen strongAuthentication onAccept={onAccept} onDecline={vi.fn()} request={{
		verifier: { type: 'origin', id: 'https://shop.example' }, ui_labels: labels, plans: [{ slots: [bank] }],
	}} />);
	const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
	expect(screen.getByText('NL02')).toBeTruthy();
	click('Pay');
	click(/Switch credential/);
	click(/101/);
	expect(screen.getByText('NL01')).toBeTruthy();
	expect(screen.queryByRole('button', { name: 'Share' })).toBeNull();
	expect(onAccept).not.toHaveBeenCalled();
	click('Pay');
	click('Share');
	expect(onAccept).toHaveBeenCalledWith({ plan: 0, slots: [[0]] });
});
