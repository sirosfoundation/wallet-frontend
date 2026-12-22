// Copyright 2026 SIROS Foundation. BSD 2-Clause License.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { WalletState } from '@/services/WalletStateSchemaVersion4';
import { browserProofs } from './proofs';
import { inventoryView } from './view';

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
	const view = inventoryView(stored);
	expect(JSON.stringify(view)).not.toContain(secret);
	expect(view.credentials[0].metadata).toEqual([
		display, { type: 'org.siros.issuance.response', value: JSON.stringify({ display: display.value }) },
	]);
	expect(view.keypairs[0].keypair).toMatchObject({ kid: 'key', alg: 'ES256', hasPrivateKey: true });
	expect(stored).toEqual(before);
});

beforeEach(() => {
	vi.stubGlobal('Worker', vi.fn());
	proofSeed.mockReset();
});
afterEach(() => { vi.unstubAllGlobals(); });

function proofs(read: () => WalletState | null, session = () => 1) {
	return browserProofs(() => ({
		getUserHandleB64u: () => 'alice', getWalletSession: session, getCalculatedWalletState: read,
	}), ['compact']);
}

it('only reads an opening for the selected, unique copy and unlocked account', async () => {
	const opening = vi.fn(() => delivery.value);
	let live = state([{ ...credential, metadata: [{ type: 'auxiliary_data', get value() { return opening(); } }] }]);
	const open = proofs(() => live);
	const { signal } = new AbortController();
	const access = await open({ account: 'alice', signal });
	expect(access?.available?.('7')).toBe(true);
	const wrong = await open({ account: 'bob', signal });
	await expect(wrong!.seed('7')).rejects.toMatchObject({ declined: true });
	expect(opening).not.toHaveBeenCalled();
	const seed = new Uint8Array(16);
	proofSeed.mockReturnValueOnce(seed);
	expect(await access!.seed('7')).toBe(seed);
	expect(proofSeed).toHaveBeenCalledWith('mdoc', delivery.value);
	for (const copies of [[credential, credential], [{ ...credential, metadata: [delivery, delivery] }]]) {
		live = state(copies);
		expect(access?.available?.('7')).toBe(false);
		await expect(access!.seed('7')).rejects.toMatchObject({ declined: true });
	}
	expect(Worker).not.toHaveBeenCalled();
});

it.each(['cancel', 'close', 'lock', 'unlock again', 'replace'])('refuses a pending opening on %s', async change => {
	let live: WalletState | null = state();
	let epoch = 1;
	const stop = new AbortController();
	const access = await proofs(() => live, () => epoch)({ account: 'alice', signal: stop.signal });
	const read = access!.seed('7');
	if (change === 'cancel') stop.abort();
	else if (change === 'close') access!.close();
	else if (change === 'unlock again') epoch++;
	else live = change === 'lock' ? null : state([{ ...credential, data: 'new' }]);
	await expect(read).rejects.toMatchObject({ declined: true });
	expect(proofSeed).not.toHaveBeenCalled();
});

it('masks provider diagnostics and clears invalid seed bytes', async () => {
	const live = state();
	const access = await proofs(() => live)({ account: 'alice', signal: new AbortController().signal });
	const invalid = new Uint8Array([5]);
	proofSeed.mockImplementationOnce(() => { throw new Error(secret); }).mockReturnValueOnce(invalid);
	await expect(access!.seed('7')).rejects.toMatchObject({ declined: true, message: '' });
	await expect(access!.seed('7')).rejects.toMatchObject({ declined: true });
	expect(invalid).toEqual(new Uint8Array([0]));
});
