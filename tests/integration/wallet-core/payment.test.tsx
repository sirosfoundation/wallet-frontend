// Copyright 2026 SIROS Foundation. BSD 2-Clause License.
import React from 'react';
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compactDecrypt, importJWK, jwtVerify } from 'jose';
import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { initSync } from '@sirosfoundation/siros-wallet-core';
import { PresentationOverviewScreen } from '@/components/flows/PresentCredentialsFlow/PresentCredentialsFlow';
import i18n from '@/i18n';
import { consumePresentationSignature } from '@sirosfoundation/siros-wallet-core/session.js';
import type { PresentationSigningRequest } from '@sirosfoundation/siros-wallet-core/session.js';

const vectors = process.env.WALLET_CORE_VECTORS;

it.skipIf(!vectors)('reviews the bank payment and binds the exact TS12 entry to the approved IBAN', async () => {
	initSync({ module: readFileSync('vendor/siros-wallet-core/engine_adapter_wasm_bg.wasm') });
	await i18n.changeLanguage('en');
	const read = (file: string) => readFileSync(join(vectors!, file));
	const { credential, metadata, base, recipient, request, entry } = JSON.parse(read('payment.json').toString());
	const holder = createPrivateKey({ key: read('test-signer.pk8'), type: 'pkcs8', format: 'der' });
	const { createWalletCore } = await import('@/lib/wallet-core/WalletCore');
	const { presentationOperation } = await import('@/lib/wscd-manager/presentation');
	const network = await import('@/lib/wallet-core/network');
	const events: string[] = [];
	const state = {
		schemaVersion: 4, settings: { openidRefreshTokenMaxAgeInSeconds: '0' },
		credentialIssuanceSessions: [], presentations: [], keypairs: [],
		credentials: [{
			credentialId: 7, batchId: 1, instanceId: 0, format: 'dc+sd-jwt', kid: 'bank',
			credentialIssuerIdentifier: 'https://issuer.bank.example', credentialConfigurationId: 'sca', data: credential,
		}],
	};
	const session = {
		keystore: {
			isOpen: () => true, getWalletSession: () => 1, getUserHandleB64u: () => 'alice',
			getCalculatedWalletState: () => state,
			async addPresentations(records) {
				expect(records).toMatchObject([{ usedCredentialIds: [7], data: '' }]);
				return [null, 'sealed', () => events.push('commit')];
			},
		},
		api: { async updatePrivateData(value) { events.push(value); } },
	};
	const client = {
		async [presentationOperation](request: PresentationSigningRequest) {
			const bytes = consumePresentationSignature(request);
			events.push(request.kid + ' ' + request.algorithm);
			return sign('sha256', bytes, { key: holder, dsaEncoding: 'ieee-p1363' });
		},
	};
	const adapter = vi.spyOn(network, 'walletNetwork').mockReturnValue({
		fetch: vi.fn(), pdp: { evaluate: async () => ({ trusted: true }) },
	});
	const types = [metadata, base].map(text => ({ key: JSON.parse(text).vct, text }));
	const wallet = createWalletCore(
		() => session as unknown as import('@/context/SessionContext').SessionContextValue,
		client as unknown as import('@/lib/wscd-manager').IWscdManagerClient,
		{
			matching: {
				key: () => ({ status: 'signature', key_id: 'bank', algorithm: 'ES256' }),
				documents: () => ({ types }), locales: () => ['en'],
			},
			async authenticate({ need }) {
				events.push(need);
				return { completed_at: Math.floor(Date.now() / 1000), factors: [
					{ category: 'knowledge', method: 'pin', length: 6 }, { category: 'possession', holder: 'software' },
				] };
			},
		},
	);
	const protocol = 'openid4vp-v1-signed';
	const verifiedOrigin = 'https://verifier.example';
	const start = (action: 'Cancel Payment' | 'Cancel' | 'Share') => wallet.present({ protocol, data: request, verifiedOrigin }, {
		deliver() { events.push('delivered'); },
		heldError: async () => ({ act: 'dismiss' }),
		async review(plan) {
			const answered = vi.fn();
			const dialog = render(<PresentationOverviewScreen strongAuthentication={wallet.strongAuthentication} request={plan} onAccept={answered} onDecline={() => answered(null)} />);
			try {
				for (const text of ['Bank account', 'Example Merchant B.V.', '€129.95', 'NL91ABNA0417164300']) {
					expect(screen.getByText(content => content.includes(text))).toBeTruthy();
				}
				if (action !== 'Cancel Payment') {
					fireEvent.click(screen.getByRole('button', { name: 'Confirm Payment' }));
					events.push('Confirm Payment');
					expect(answered).not.toHaveBeenCalled();
					expect(screen.getByText(content => content.includes('€129.95'))).toBeTruthy();
				}
				fireEvent.click(screen.getByRole('button', { name: action }));
				events.push(action);
				return answered.mock.calls[0][0];
			} finally {
				dialog.unmount();
			}
		},
	});
	try {
		await wallet.refreshStatus({ onlyStale: true });
		expect((await start('Cancel Payment')).status).toBe('cancelled');
		expect(events.splice(0)).toEqual(['Cancel Payment', 'delivered']);
		expect((await start('Cancel')).status).toBe('cancelled');
		expect(events.splice(0)).toEqual(['Confirm Payment', 'Cancel', 'delivered']);
		const result = await start('Share');
		expect(events).toEqual(['Confirm Payment', 'Share', 'strong', 'bank ES256', 'delivered', 'sealed', 'commit']);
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
		await wallet.dispose();
		adapter.mockRestore();
	}
});
