import { expect, it, vi } from 'vitest';
import { type WalletState } from './WalletStateSchemaVersion4';
import { proofAccess, unlockedWallet, type UnlockedWallet } from './WalletStateView';

const proofSeed = vi.hoisted(() => vi.fn());
vi.mock('@/lib/wallet-core/load', async original => ({
	...await original<typeof import('@/lib/wallet-core/load')>(), loadWalletCore: async () => ({ proofSeed }),
}));

const secret = 'private-marker';
const delivery = { type: 'auxiliary_data', value: [{ type: 'commitment', opening: secret }] };
const credential = {
	credentialId: 7, batchId: 5, instanceId: 0, format: 'mso_mdoc', data: 'mdoc', kid: 'key',
	credentialIssuerIdentifier: 'https://issuer.example', credentialConfigurationId: 'pid',
	metadata: [delivery],
};

function state(credentials = [credential]): WalletState {
	return {
		schemaVersion: 4, credentials, settings: { openidRefreshTokenMaxAgeInSeconds: '0' },
		extensions: { private: { value: secret } }, presentations: [],
		keypairs: [{ kid: 'key', keypair: {
			kid: 'key', alg: 'ES256', did: 'did:key:x', publicKey: {}, privateKey: { d: secret },
		} }],
		credentialIssuanceSessions: [{
			credentialIssuerIdentifier: 'https://issuer.example', credentialConfigurationId: 'pid',
			credentialEndpoint: { transactionId: 'pending' }, created: 0, sessionId: 2, state: 's', code_verifier: secret,
		}],
	};
}

it('keeps protected V4 members, key material and grant secrets out of the wallet view without changing sync data', () => {
	const stored = state();
	const display = { type: 'display', value: [{ name: 'PID' }] };
	stored.credentials[0] = {
		...credential, metadata: [display, delivery, { type: 'unknown', value: secret },
			{ type: 'claims', value: [{ secret_seed: secret }] },
			{ type: 'org.siros.issuance.response', value: JSON.stringify({ display: display.value, auxiliary_data: delivery.value }) }],
	};
	const before = structuredClone(stored);
	const { view } = unlockedWallet('alice', stored);
	expect(JSON.stringify(view)).not.toContain(secret);
	expect(view.credentials[0].metadata).toEqual([
		display, { type: 'org.siros.issuance.response', value: JSON.stringify({ display: display.value }) },
	]);
	expect(view.keypairs[0].keypair).toEqual({ kid: 'key', alg: 'ES256', hasPrivateKey: true });
	expect(stored).toEqual(before);
});

it('inspects only the type until a unique credential is selected and the opening checked in Rust', async () => {
	const opening = vi.fn(() => delivery.value);
	let live = unlockedWallet('alice', state([{ ...credential, metadata: [{ type: 'auxiliary_data', get value() { return opening(); } }] }]));
	const access = proofAccess(() => live);
	const { signal } = new AbortController();
	expect(access.hasProofSeed('7')).toBe(true);
	await expect(access.readProofSeed('bob', '7', signal)).rejects.toMatchObject({ declined: true });
	expect(opening).not.toHaveBeenCalled();
	const seed = new Uint8Array(16);
	proofSeed.mockReturnValueOnce(seed);
	expect(await access.readProofSeed('alice', '7', signal)).toBe(seed);
	expect(proofSeed).toHaveBeenCalledWith('mdoc', delivery.value);
	for (const copies of [[credential, credential], [{ ...credential, metadata: [delivery, delivery] }]]) {
		live = unlockedWallet('alice', state(copies));
		expect(access.hasProofSeed('7')).toBe(false);
		await expect(access.readProofSeed('alice', '7', signal)).rejects.toMatchObject({ declined: true });
	}
});

it('refuses cancellation, lock, replacement and commitment failure without exposing provider diagnostics', async () => {
	proofSeed.mockClear();
	let live: UnlockedWallet | null = unlockedWallet('alice', state());
	const { readProofSeed } = proofAccess(() => live);
	for (const change of ['cancel', 'lock', 'replace']) {
		const stop = new AbortController();
		const read = readProofSeed('alice', '7', stop.signal);
		if (change === 'cancel') stop.abort();
		else live = change === 'lock' ? null : unlockedWallet('alice', state([{ ...credential, data: 'new' }]));
		await expect(read).rejects.toMatchObject({ declined: true });
		live = unlockedWallet('alice', state());
	}
	expect(proofSeed).not.toHaveBeenCalled();
	proofSeed.mockImplementationOnce(() => { throw new Error(secret); });
	await expect(readProofSeed('alice', '7', new AbortController().signal)).rejects.toMatchObject({ declined: true, message: '' });
});
