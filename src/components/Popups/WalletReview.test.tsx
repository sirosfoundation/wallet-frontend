import React from 'react';
import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import Modal from 'react-modal';
import type { ReviewOption, ReviewScreen } from '@sirosfoundation/siros-wallet-core';
import i18n from '@/i18n';
import WalletReview from './WalletReview';

const labels = { transaction_title: 'Review', affirmative_action_label: 'Share', denial_action_label: 'Cancel' };
const card = { title: 'Identity', icon: { kind: 'wallet', media: 'image/png' } } as const;
const copy = (credential_id: string, value: string): ReviewOption => ({
	credential_id, card, type: 'PID', format: 'dc+sd-jwt',
	items: [{ id: ['name'], label: 'Name', value }],
});
const field = (label: string, value: string) => ({ id: [label], label, value });

it('reviews the exact disclosures and transaction, then returns ordered positions including omitted slots', async () => {
	await i18n.changeLanguage('en');
	Modal.setAppElement(document.createElement('div'));
	const onClose = vi.fn();
	const identity = { required: true, multiple: true, selected: [0], options: [copy('101', 'Ann'), copy('102', 'Bea')] };
	const request: ReviewScreen = {
		verifier: { type: 'origin', id: 'https://shop.example' }, ui_labels: labels,
		plans: [{ slots: [identity] }, { slots: [
			identity,
			{ ...identity, required: false, selected: [] },
			{ ...identity, multiple: false, options: [{ ...copy('103', 'Over 18'), format: 'zkp_req' }],
				transaction: {
					type: 'payment',
					ui_labels: { ...labels, transaction_title: 'Payment', affirmative_action_label: 'Pay', security_hint: 'Check the total' },
					payment: { counterparty: field('To', 'Bookshop'), amount: field('Total', '€42') },
					items: [
						{ id: [], label: 'Delivery', items: [field('City', 'Paris')] },
						{ id: ['note'], label: 'Label alone', value_type: 'string', raw: null },
					],
				},
			},
		] }],
	};
	const { rerender } = render(<WalletReview screen={request} onClose={onClose} />);
	fireEvent.click(screen.getAllByRole('radio')[1]);
	const pay = screen.getByRole('button', { name: 'Pay' });
	expect(pay).toHaveProperty('disabled', true);
	const [first, second] = screen.getAllByRole('checkbox');
	fireEvent.click(second);
	expect(screen.queryByText('Ann')).toBeNull();
	for (const value of ['Bea', 'Over 18', 'Check the total', 'Bookshop', '€42', 'Paris', 'Label alone']) {
		expect(screen.getByText(value)).toBeTruthy();
	}
	fireEvent.click(first);
	fireEvent.click(pay);
	expect(onClose).toHaveBeenCalledWith({ plan: 1, slots: [[1, 0], [], [0]] });

	rerender(<WalletReview screen={{ ...request, plans: [{ slots: [identity] }] }} onClose={onClose} />);
	expect(screen.getByRole('button', { name: 'Share' })).toHaveProperty('disabled', true);
	fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
	expect(onClose).toHaveBeenLastCalledWith(null);
});

it('requires a choice and visible details from each selected slot, then lets the user cancel', () => {
	Modal.setAppElement(document.createElement('div'));
	const onClose = vi.fn();
	const disclosure = { required: false, multiple: true, selected: [], options: [copy('101', 'Ann')] };
	const proof = { ...copy('102', ''), format: 'zkp_req', items: [{ id: [], label: 'Age', raw: true }] };
	const request: ReviewScreen = {
		verifier: { type: 'origin', id: 'https://shop.example' }, ui_labels: labels,
		plans: [{ slots: [disclosure, { ...disclosure, options: [proof] }] }],
	};
	render(<WalletReview screen={request} onClose={onClose} />);
	const share = screen.getByRole('button', { name: 'Share' });
	const [identity, age] = screen.getAllByRole('checkbox');
	expect(share).toHaveProperty('disabled', true);
	fireEvent.click(identity);
	expect(share).toHaveProperty('disabled', false);
	fireEvent.click(age);
	expect(screen.getByText('What you will prove')).toBeTruthy();
	expect(share).toHaveProperty('disabled', true);
	fireEvent.click(share);
	fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
	expect(onClose.mock.calls).toEqual([[null]]);
});

it('blocks incomplete payments and multiple authorizations under one confirmation', () => {
	Modal.setAppElement(document.createElement('div'));
	const onClose = vi.fn();
	const payment = { counterparty: field('To', 'Bookshop'), amount: field('Total', '€42') };
	const transaction = { type: 'payment', ui_labels: labels, items: [], payment };
	const slot = { required: true, multiple: false, selected: [0], options: [copy('1', 'Ann')], transaction };
	const request: ReviewScreen = {
		verifier: { type: 'origin', id: 'https://shop.example' }, ui_labels: labels,
		plans: [{ slots: [{ ...slot, transaction: { ...transaction, payment: { ...payment, amount: field('Total', '') } } }] }],
	};
	const { rerender } = render(<WalletReview screen={request} onClose={onClose} />);
	expect(screen.getByRole('button', { name: 'Share' })).toHaveProperty('disabled', true);
	const second = { ...slot, transaction: { ...transaction, payment: { ...payment, amount: field('Total', '€87') } } };
	rerender(<WalletReview screen={{ ...request, plans: [{ slots: [slot, second] }] }} onClose={onClose} />);
	expect(screen.getByText('€42')).toBeTruthy();
	expect(screen.getByText('€87')).toBeTruthy();
	expect(screen.getByRole('button', { name: 'Share' })).toHaveProperty('disabled', true);
});

it('switches between same-name copies without retaining the previous disclosure or losing focus', () => {
	Modal.setAppElement(document.createElement('div'));
	const onClose = vi.fn();
	const slot = { required: true, multiple: false, selected: [0], options: [copy('101', 'Ann'), copy('102', 'Bea')] };
	render(<WalletReview screen={{
		verifier: { type: 'origin', id: 'https://shop.example' }, ui_labels: labels, plans: [{ slots: [slot] }],
	}} onClose={onClose} />);
	const share = screen.getByRole('button', { name: 'Share' });
	expect(share).toHaveProperty('disabled', true);
	fireEvent.click(screen.getByRole('radio', { name: /101/ }));
	expect(screen.getByText('Ann')).toBeTruthy();
	const change = screen.getByRole('button', { name: /Switch credential/ });
	expect(document.activeElement).toBe(change);
	fireEvent.click(change);
	expect(document.activeElement).toBe(screen.getByRole('radio', { name: /101/ }));
	fireEvent.click(screen.getByRole('radio', { name: /102/ }));
	expect(screen.queryByText('Ann')).toBeNull();
	expect(screen.getByText('Bea')).toBeTruthy();
	fireEvent.click(share);
	expect(onClose).toHaveBeenCalledWith({ plan: 0, slots: [[1]] });
});

it('removes the transaction and its confirmation when its only optional credential is unchecked', () => {
	Modal.setAppElement(document.createElement('div'));
	const onClose = vi.fn();
	const identity = { required: true, multiple: false, selected: [0], options: [copy('101', 'Ann')] };
	const transaction = {
		type: 'access', items: [field('Access', 'Read balance')],
		ui_labels: { ...labels, transaction_title: 'Account access', affirmative_action_label: 'Allow access' },
	};
	const account = { ...identity, required: false, options: [copy('102', 'Bank')], transaction };
	render(<WalletReview screen={{
		verifier: { type: 'origin', id: 'https://shop.example' }, ui_labels: labels, plans: [{ slots: [identity, account] }],
	}} onClose={onClose} />);
	const optional = screen.getByRole('checkbox');
	fireEvent.click(optional);
	expect(screen.getByRole('button', { name: 'Allow access' })).toBeTruthy();
	expect(screen.getByText('Read balance')).toBeTruthy();
	fireEvent.click(optional);
	expect(screen.queryByText('Read balance')).toBeNull();
	fireEvent.click(screen.getByRole('button', { name: 'Share' }));
	expect(onClose).toHaveBeenCalledWith({ plan: 0, slots: [[0], []] });
});
