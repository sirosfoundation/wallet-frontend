import React from 'react';
import { beforeAll, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import Modal from 'react-modal';
import type { ReviewOption, ReviewScreen } from '@sirosfoundation/siros-wallet-core';
import i18n from '@/i18n';
import { PresentationOverviewScreen, PresentCredentialsFlow } from './PresentCredentialsFlow';
import SessionContext from '@/context/SessionContext';

const consent = (request: ReviewScreen, onClose: (choice: unknown) => void) => (
	<PresentationOverviewScreen strongAuthentication request={request} onAccept={onClose} onDecline={() => onClose(null)} />
);

const session = { api: { getSession: () => ({ displayName: 'Alice' }) } } as React.ContextType<typeof SessionContext>;
const labels = { transaction_title: 'Review', affirmative_action_label: 'Share', denial_action_label: 'Cancel' };
const card = { title: 'Identity', icon: { kind: 'wallet', media: 'image/png' } } as const;
const copy = (credential_id: string, value: string): ReviewOption => ({
	credential_id, card, type: 'PID', format: 'dc+sd-jwt',
	items: [{ id: ['name'], label: 'Name', value }],
});
const field = (label: string, value: string) => ({ id: [label], label, value });

beforeAll(async () => {
	await i18n.changeLanguage('en');
	Modal.setAppElement(document.createElement('div'));
});

it('reviews the exact disclosures and transaction, then returns ordered positions including omitted slots', () => {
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
	const { rerender } = render(consent(request, onClose));
	fireEvent.click(screen.getAllByRole('radio')[1]);
	expect(screen.queryByText('Ann')).toBeNull();
	for (const value of ['Over 18', 'Check the total', 'Bookshop', '€42', 'Paris', 'Label alone']) {
		expect(screen.getByText(value)).toBeTruthy();
	}
	fireEvent.click(screen.getByRole('button', { name: 'Pay' }));
	expect(onClose).not.toHaveBeenCalled();
	expect(screen.getByText('Bookshop')).toBeTruthy();
	expect(screen.getByText('€42')).toBeTruthy();
	expect(screen.queryByText('Paris')).toBeNull();
	const [first, second] = screen.getAllByRole('checkbox');
	expect(first).toHaveProperty('checked', true);
	expect(screen.getByText('Ann')).toBeTruthy();
	fireEvent.click(first);
	expect(screen.getByRole('button', { name: 'Share' })).toHaveProperty('disabled', true);
	fireEvent.click(second);
	expect(screen.queryByText('Ann')).toBeNull();
	expect(screen.getByText('Bea')).toBeTruthy();
	fireEvent.click(first);
	fireEvent.click(screen.getByRole('button', { name: 'Share' }));
	expect(onClose).toHaveBeenCalledWith({ plan: 1, slots: [[1, 0], [], [0]] });

	rerender(consent({ ...request, plans: [{ slots: [identity] }] }, onClose));
	expect(screen.queryByText('Bea')).toBeNull();
	expect(screen.getByRole('button', { name: 'Share' })).toHaveProperty('disabled', false);
	fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
	expect(onClose).toHaveBeenLastCalledWith(null);
});

it('requires a choice and visible details from each selected slot, then lets the user cancel', () => {
	const onClose = vi.fn();
	const disclosure = { required: false, multiple: true, selected: [], options: [copy('101', 'Ann')] };
	const proof = { ...copy('102', ''), format: 'zkp_req', items: [{ id: [], label: 'Age', raw: true }] };
	const request: ReviewScreen = {
		verifier: { type: 'origin', id: 'https://shop.example' }, ui_labels: labels,
		plans: [{ slots: [disclosure, { ...disclosure, options: [proof] }] }],
	};
	render(consent(request, onClose));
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
	const onClose = vi.fn();
	const payment = { counterparty: field('To', 'Bookshop'), amount: field('Total', '€42') };
	const transaction = { type: 'payment', ui_labels: labels, items: [], payment };
	const slot = { required: true, multiple: false, selected: [0], options: [copy('1', 'Ann')], transaction };
	const request: ReviewScreen = {
		verifier: { type: 'origin', id: 'https://shop.example' }, ui_labels: labels,
		plans: [{ slots: [{ ...slot, transaction: { ...transaction, payment: { ...payment, amount: field('Total', '') } } }] }],
	};
	const { rerender } = render(consent(request, onClose));
	expect(screen.getByRole('button', { name: 'Share' })).toHaveProperty('disabled', true);
	const second = { ...slot, transaction: { ...transaction, payment: { ...payment, amount: field('Total', '€87') } } };
	rerender(consent({ ...request, plans: [{ slots: [slot, second] }] }, onClose));
	expect(screen.getByText('€42')).toBeTruthy();
	expect(screen.getByText('€87')).toBeTruthy();
	expect(screen.getByRole('button', { name: 'Share' })).toHaveProperty('disabled', true);
});

it('switches between same-name copies without retaining the previous disclosure or losing focus', () => {
	const onClose = vi.fn();
	const slot = { required: true, multiple: false, selected: [0], options: [copy('101', 'Ann'), copy('102', 'Bea')] };
	render(consent({
		verifier: { type: 'origin', id: 'https://shop.example' }, ui_labels: labels, plans: [{ slots: [slot] }],
	}, onClose));
	const share = screen.getByRole('button', { name: 'Share' });
	expect(share).toHaveProperty('disabled', false);
	expect(screen.getByText('Ann')).toBeTruthy();
	expect(onClose).not.toHaveBeenCalled();
	const change = screen.getByRole('button', { name: /Switch credential/ });
	change.focus();
	fireEvent.click(change);
	expect(screen.getByRole('dialog')).toBeTruthy();
	fireEvent.click(screen.getByRole('button', { name: /102/ }));
	expect(document.activeElement).toBe(change);
	expect(screen.queryByText('Ann')).toBeNull();
	expect(screen.getByText('Bea')).toBeTruthy();
	fireEvent.click(share);
	expect(onClose).toHaveBeenCalledWith({ plan: 0, slots: [[1]] });
});

it('removes the transaction and its confirmation when its only optional credential is unchecked', () => {
	const onClose = vi.fn();
	const identity = { required: true, multiple: false, selected: [0], options: [copy('101', 'Ann')] };
	const transaction = {
		type: 'access', items: [field('Access', 'Read balance')],
		ui_labels: { ...labels, transaction_title: 'Account access', affirmative_action_label: 'Allow access' },
	};
	const account = { ...identity, required: false, options: [copy('102', 'Bank')], transaction };
	render(consent({
		verifier: { type: 'origin', id: 'https://shop.example' }, ui_labels: labels, plans: [{ slots: [identity, account] }],
	}, onClose));
	const optional = screen.getByRole('checkbox');
	expect(optional).toHaveProperty('checked', true);
	expect(screen.getByRole('button', { name: 'Allow access' })).toBeTruthy();
	expect(screen.getByText('Read balance')).toBeTruthy();
	fireEvent.click(optional);
	expect(screen.queryByText('Read balance')).toBeNull();
	fireEvent.click(screen.getByRole('button', { name: 'Share' }));
	expect(onClose).toHaveBeenCalledWith({ plan: 0, slots: [[0], []] });
});

it('requires a new confirmation after changing the payment credential', () => {
	const onClose = vi.fn();
	const transaction = {
		type: 'payment', items: [field('Reference', 'Order 108')],
		ui_labels: { ...labels, transaction_title: 'Payment', affirmative_action_label: 'Pay' },
		payment: { counterparty: field('To', 'Bookshop'), amount: field('Total', '€42') },
	};
	const bank = { required: true, multiple: false, selected: [1], options: [copy('101', 'Ann'), copy('102', 'Bea')], transaction };
	render(consent({
		verifier: { type: 'origin', id: 'https://shop.example' }, ui_labels: labels, plans: [{ slots: [bank] }],
	}, onClose));
	expect(screen.getByText('Bea')).toBeTruthy();
	fireEvent.click(screen.getByRole('button', { name: 'Pay' }));
	fireEvent.click(screen.getByRole('button', { name: /Switch credential/ }));
	fireEvent.click(screen.getByRole('button', { name: /101/ }));
	expect(screen.getByText('Ann')).toBeTruthy();
	expect(screen.getByText('Order 108')).toBeTruthy();
	expect(screen.queryByRole('button', { name: 'Share' })).toBeNull();
	fireEvent.click(screen.getByRole('button', { name: 'Pay' }));
	fireEvent.click(screen.getByRole('button', { name: 'Review payment details' }));
	expect(screen.getByText('Order 108')).toBeTruthy();
	expect(onClose).not.toHaveBeenCalled();
	fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
	expect(onClose.mock.calls).toEqual([[null]]);
});

it('shows registration warnings and waits for embedded disclosure images to load', () => {
	const option = copy('1', 'Alice');
	option.items.push({
		id: ['photo'], label: 'Photo',
		value: { kind: 'embedded', width: 1, height: 1, media: 'image/png', data: 'data:image/png;base64,AA==' },
	});
	const onClose = vi.fn();
	render(consent({
		verifier: {
			type: 'origin', id: 'https://example.org', client_name: 'Shop',
			items: [{
				id: ['registration'], label: 'registration',
				items: [{ id: ['registration', 'code'], label: 'code', value: '\u2068unregistered\u2069' }],
			}],
		},
		ui_labels: labels,
		plans: [{ slots: [{ required: true, multiple: false, selected: [0], options: [option] }] }],
	}, onClose));
	expect(screen.getByText('The requester has no registration certificate.')).toBeTruthy();
	expect(screen.getByText('https://example.org')).toBeTruthy();
	const share = screen.getByRole('button', { name: 'Share' });
	const image = screen.getByRole('img', { name: 'Photo' });
	fireEvent.error(image);
	expect(share).toHaveProperty('disabled', true);
	fireEvent.load(image);
	expect(share).toHaveProperty('disabled', false);
	fireEvent.error(image);
	expect(share).toHaveProperty('disabled', true);
	fireEvent.click(share);
	expect(onClose).not.toHaveBeenCalled();
});

it('allows only one variant of each credential in a multiple selection', () => {
	const onClose = vi.fn();
	const identity = { required: true, multiple: true, selected: [1], options: [copy('101', 'Ann'), copy('101', 'Bea')] };
	render(consent({
		verifier: { type: 'origin', id: 'https://shop.example' }, ui_labels: labels, plans: [{ slots: [identity] }],
	}, onClose));
	const first = screen.getByRole('checkbox', { name: /101 \(1\)/ });
	const second = screen.getByRole('checkbox', { name: /101 \(2\)/ });
	expect(first).toHaveProperty('disabled', true);
	fireEvent.click(second);
	fireEvent.click(first);
	expect(second).toHaveProperty('disabled', true);
	fireEvent.click(screen.getByRole('button', { name: 'Share' }));
	expect(onClose).toHaveBeenCalledWith({ plan: 0, slots: [[0]] });
});

it('keeps the wallet header, held-error prompt, success warning and explicit return action', () => {
	const onClose = vi.fn();
	const { rerender } = render(<SessionContext.Provider value={session}>
		<PresentCredentialsFlow view={{
			status: 'held-error', title: 'Missing credential', description: 'No matching identity card',
			recipient: 'shop.example', error: 'no_match', onClose,
		}} />
	</SessionContext.Provider>);
	for (const text of ['Alice', 'Missing credential', 'No matching identity card', 'shop.example', 'no_match']) {
		expect(screen.getByText(text)).toBeTruthy();
	}
	fireEvent.click(screen.getByRole('button', { name: 'Send error' }));
	expect(onClose).toHaveBeenCalledWith('return');
	rerender(<SessionContext.Provider value={session}>
		<PresentCredentialsFlow view={{
			status: 'shared', result: { verifierName: 'Bookshop', warning: 'History not saved', redirectUri: 'https://shop.example' }, onClose,
		}} />
	</SessionContext.Provider>);
	expect(screen.getByText('Success!')).toBeTruthy();
	expect(screen.getByText(/shared with Bookshop/)).toBeTruthy();
	expect(screen.getByRole('alert').textContent).toBe('History not saved');
	expect(onClose).toHaveBeenCalledTimes(1);
	fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
	expect(onClose).toHaveBeenCalledTimes(2);
});

it('preserves overlapping text styles, isolates and mandatory labels supplied by the wallet', () => {
	const onClose = vi.fn();
	const option = copy('1', 'Alice');
	option.items = [{
		id: ['name'], label: 'Name', value: {
			text: '\u2068Alice\u2069',
			spans: [{ start: 1, end: 5, style: 'bold' }, { start: 2, end: 6, style: 'underline' }],
		},
	}];
	const request = {
		verifier: { type: 'origin', id: 'https://example.org' }, ui_labels: labels,
		plans: [{ slots: [{ required: true, multiple: false, selected: [0], options: [option] }] }],
	};
	const { rerender } = render(consent(request, onClose));
	const middle = screen.getByText('lic');
	expect(middle.className).toBe('font-bold underline');
	expect(middle.parentElement.textContent).toBe('\u2068Alice\u2069');
	expect(screen.getByRole('button', { name: 'Share' })).toHaveProperty('disabled', false);
	rerender(consent({ ...request, ui_labels: { ...labels, transaction_title: '\u2068 \u2069' } }, onClose));
	expect(screen.getByRole('button', { name: 'Share' })).toHaveProperty('disabled', true);
	expect(onClose).not.toHaveBeenCalled();
});

it('blocks required images that are pending or refer to remote locations', () => {
	const onClose = vi.fn();
	const option = copy('1', 'Alice');
	option.items = [
		{ id: ['a'], label: 'Photo', value: { kind: 'pending' } },
		{ id: ['b'], label: 'Location', value: {
			kind: 'embedded', width: 1, height: 1, media: 'image/png', data: 'https://example.org/image.png',
		} },
	];
	render(consent({
		verifier: { type: 'origin', id: 'https://shop.example' }, ui_labels: labels,
		plans: [{ slots: [{ required: true, multiple: false, selected: [0], options: [option] }] }],
	}, onClose));
	expect(screen.getAllByText('Image unavailable')).toHaveLength(2);
	expect(screen.queryByRole('img')).toBeNull();
	expect(screen.getByRole('button', { name: 'Share' })).toHaveProperty('disabled', true);
	expect(onClose).not.toHaveBeenCalled();
});

it.each([
	[undefined, 'Close'],
	['https://shop.example', 'Continue'],
])('waits for the user to close an error with return URL %s', (redirectUri, label) => {
	const onClose = vi.fn();
	render(<SessionContext.Provider value={session}>
		<PresentCredentialsFlow view={{
			status: 'error', state: { title: 'Request declined', description: 'No data shared', onClose, redirectUri },
		}} />
	</SessionContext.Provider>);
	expect(screen.getByText('No data shared')).toBeTruthy();
	expect(onClose).not.toHaveBeenCalled();
	fireEvent.click(screen.getByRole('button', { name: label }));
	expect(onClose).toHaveBeenCalledOnce();
});

it('explains why a presence-only wallet cannot authorize a payment before confirmation', () => {
	const payment = { counterparty: field('To', 'Bookshop'), amount: field('Total', '€42') };
	const transaction = { type: 'payment', ui_labels: labels, items: [], payment };
	const slot = { required: true, multiple: false, selected: [0], options: [copy('1', 'Ann')], transaction };
	const request = {
		verifier: { type: 'origin', id: 'https://shop.example' },
		ui_labels: labels, plans: [{ slots: [slot] }],
	};
	const onDecline = vi.fn();
	render(<PresentationOverviewScreen request={request} strongAuthentication={false}
		onAccept={vi.fn()} onDecline={onDecline} />);
	expect(screen.getByText(/strong authentication/)).toBeTruthy();
	expect(screen.getByRole('button', { name: 'Share' })).toHaveProperty('disabled', true);
	fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
	expect(onDecline).toHaveBeenCalledOnce();
});
