// Copyright 2026 SIROS Foundation. BSD 2-Clause License.
import { createPrivateKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { initSync } from '@sirosfoundation/siros-wallet-core';
import { consumePresentationSignature } from '@sirosfoundation/siros-wallet-core/session.js';
import { PresentationOverviewScreen } from '@/components/flows/PresentCredentialsFlow/PresentCredentialsFlow';
import { createWalletCore } from '@/lib/wallet-core/WalletCore';
import type { SessionContextValue } from '@/context/SessionContext';
import i18n from '@/i18n';

vi.mock('@/lib/wallet-core/network', () => ({
	walletNetwork: () => ({ network: () => ({ fetch: vi.fn(), pdp: { evaluate: async () => ({ trusted: true }) } }) }),
}));

const vectors = process.env.WALLET_CORE_VECTORS;

it.skipIf(!vectors)('waits for sharing after payment confirmation and records the delivered copy without claims', async () => {
	initSync({ module: readFileSync('vendor/siros-wallet-core/engine_adapter_wasm_bg.wasm') });
	await i18n.changeLanguage('en');
	const read = (file: string) => readFileSync(join(vectors!, file));
	const { credential, metadata, base, request } = JSON.parse(read('payment.json').toString());
	const holder = createPrivateKey({ key: read('test-signer.pk8'), type: 'pkcs8', format: 'der' });
	const events: string[] = [];
	const session = {
		keystore: {
			getUserHandleB64u: () => 'alice',
			getCalculatedWalletState: () => ({
				credentials: [{ credentialId: 7, format: 'dc+sd-jwt', kid: 'bank', data: credential }],
				presentations: [], keypairs: [],
			}),
			async addPresentations(records) {
				expect(records).toMatchObject([{ usedCredentialIds: [7], data: '' }]);
				return [null, 'sealed', () => events.push('commit')];
			},
		},
		api: { async updatePrivateData(value) { events.push(value); } },
	} as unknown as SessionContextValue;
	const wallet = createWalletCore(() => session, {
		async signPresentation(ask) {
			events.push(ask.kid);
			return sign('sha256', consumePresentationSignature(ask), { key: holder, dsaEncoding: 'ieee-p1363' });
		},
	}, {
		matching: {
			key: () => ({ status: 'signature', key_id: 'bank', algorithm: 'ES256' }),
			documents: () => ({ types: [metadata, base].map(text => ({ key: JSON.parse(text).vct, text })) }),
		},
		async authenticate({ need }) {
			events.push(need);
			return { completed_at: Math.floor(Date.now() / 1000), factors: [
				{ category: 'knowledge', method: 'pin', length: 6 }, { category: 'possession', holder: 'software' },
			] };
		},
	});
	try {
		await wallet.present({ protocol: 'openid4vp-v1-signed', data: request, verifiedOrigin: 'https://verifier.example' }, {
			deliver() { events.push('delivered'); },
			heldError: async () => ({ act: 'dismiss' }),
			async review(plan) {
				const answer = vi.fn();
				render(<PresentationOverviewScreen request={plan} strongAuthentication={wallet.strongAuthentication}
					onAccept={answer} onDecline={() => answer(null)} />);
				expect(screen.getByText(/€129.95/)).toBeTruthy();
				fireEvent.click(screen.getByRole('button', { name: 'Confirm Payment' }));
				expect(answer).not.toHaveBeenCalled();
				expect(screen.getByText(/NL91ABNA0417164300/)).toBeTruthy();
				fireEvent.click(screen.getByRole('button', { name: 'Share' }));
				return answer.mock.calls[0][0];
			},
		});
		expect(events).toEqual(['strong', 'bank', 'delivered', 'sealed', 'commit']);
	} finally {
		await wallet.dispose();
	}
});
