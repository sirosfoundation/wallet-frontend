// Copyright 2026 SIROS Foundation. BSD 2-Clause License.
import React from 'react';
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compactDecrypt, importJWK, jwtVerify } from 'jose';
import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import Modal from 'react-modal';
import { initSync } from '@sirosfoundation/siros-wallet-core';
import WalletReview from '@/components/Popups/WalletReview';
import i18n from '@/i18n';
import { unlockedWallet } from '@/services/WalletStateView';
import { openWalletInventory } from './inventory';
import { present, type PresentationServices } from './present';

const vectors = process.env.WALLET_CORE_VECTORS;

it.skipIf(!vectors)('reviews the bank payment and binds the exact TS12 entry to the approved IBAN', async () => {
	initSync({ module: readFileSync('vendor/siros-wallet-core/engine_adapter_wasm_bg.wasm') });
	await i18n.changeLanguage('en');
	Modal.setAppElement(document.createElement('div'));
	const read = (file: string) => readFileSync(join(vectors!, file));
	const { credential, metadata, base, recipient, request, entry } = JSON.parse(read('payment.json').toString());
	const holder = createPrivateKey({ key: read('test-signer.pk8'), type: 'pkcs8', format: 'der' });
	const { view } = unlockedWallet('alice', {
		schemaVersion: 4, settings: { openidRefreshTokenMaxAgeInSeconds: '0' },
		credentialIssuanceSessions: [], presentations: [], keypairs: [],
		credentials: [{
			credentialId: 7, batchId: 1, instanceId: 0, format: 'dc+sd-jwt', kid: 'bank',
			credentialIssuerIdentifier: 'https://issuer.bank.example', credentialConfigurationId: 'sca', data: credential,
		}],
	});
	let language = 'en';
	const types = [metadata, base].map(text => ({ key: JSON.parse(text).vct, text }));
	const inventory = await openWalletInventory(() => ({
		getUserHandleB64u: () => 'alice', isOpen: () => true, getCalculatedWalletState: () => view,
	}), {
		key: () => ({ status: 'signature', key_id: 'bank', algorithm: 'ES256' }),
		documents: () => ({ types }), locales: () => [language],
	});
	const protocol = 'openid4vp-v1-signed';
	const verifiedOrigin = 'https://verifier.example';
	const events: string[] = [];
	let action = 'Cancel Payment';
	const services: PresentationServices = {
		signal: new AbortController().signal,
		fetch: vi.fn(), pdp: { evaluate: async () => ({ trusted: true }) },
		heldError: async () => ({ act: 'dismiss' }),
		async review(plan) {
			const answered = vi.fn();
			const dialog = render(<WalletReview screen={plan} onClose={answered} />);
			try {
				for (const text of ['Bank account', 'Example Merchant B.V.', '€129.95', 'NL91ABNA0417164300']) {
					expect(screen.getByText(content => content.includes(text))).toBeTruthy();
				}
				fireEvent.click(screen.getByRole('button', { name: action }));
				events.push(action);
				return answered.mock.calls[0][0];
			} finally {
				dialog.unmount();
			}
		},
		async authenticate({ need }) {
			events.push(need);
			return { completed_at: Math.floor(Date.now() / 1000), factors: [
				{ category: 'knowledge', method: 'pin', length: 6 }, { category: 'possession', holder: 'software' },
			] };
		},
		keys: { async signApproved(kid, data, algorithm, check) {
			check();
			events.push(kid + ' ' + algorithm);
			return sign('sha256', data, { key: holder, dsaEncoding: 'ieee-p1363' });
		} },
		async save() { events.push('saved'); },
	};
	const start = () => present(inventory, { protocol, data: request, verifiedOrigin }, services);
	try {
		expect(inventory.matchDcApi(protocol, request, verifiedOrigin).candidates).toEqual([{ query: 'pay', ids: ['7'] }]);
		const before = inventory.operation(services).reading();
		language = 'de';
		expect(() => before.check(['7'])).toThrow('Review metadata changed');
		language = 'en';
		expect((await start()).status).toBe('cancelled');
		expect(events).toEqual(['Cancel Payment']);
		action = 'Confirm Payment';
		const result = await start();
		expect(events).toEqual(['Cancel Payment', 'Confirm Payment', 'strong', 'bank ES256', 'saved']);
		if (result.status !== 'presented' || result.delivery.channel !== 'dc_api') throw new Error('Missing DC API response');
		const { response } = result.delivery.response as { response: string };
		const { plaintext } = await compactDecrypt(response, await importJWK(JSON.parse(recipient), 'ECDH-ES'));
		const { vp_token } = JSON.parse(new TextDecoder().decode(plaintext));
		expect(Object.keys(vp_token)).toEqual(['pay']);
		const { pay } = vp_token;
		expect(pay).toHaveLength(1);
		const parts = pay[0].split('~');
		expect(parts).toHaveLength(3);
		const [issuer, disclosure, binding] = parts;
		expect(issuer).toBe(credential.split('~')[0]);
		expect(JSON.parse(Buffer.from(disclosure, 'base64url').toString()).slice(1)).toEqual(['iban', 'NL91ABNA0417164300']);
		const { payload } = await jwtVerify(binding, createPublicKey(holder), { audience: 'origin:' + verifiedOrigin });
		const digest = (value: string) => createHash('sha256').update(value).digest('base64url');
		expect(payload).toMatchObject({
			nonce: 'challenge', amr: [{ knowledge: 'pin_6_or_more_digits' }, { possession: 'other' }],
			sd_hash: digest(issuer + '~' + disclosure + '~'),
			transaction_data_hashes_alg: 'sha-256', transaction_data_hashes: [digest(entry)],
		});
	} finally {
		inventory.close();
	}
});
