// Copyright 2026 SIROS Foundation. BSD 2-Clause License.
// @vitest-environment node
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { initSync, WalletMatcher } from '@sirosfoundation/siros-wallet-core';
import { createInventory } from '@sirosfoundation/siros-wallet-core/inventory.js';
import { walletInventory } from '@/lib/wallet-core/inventory';
import { browserProofSupport } from '@/lib/wallet-core/proofs';
import type { CurrentSchema } from '@/services/WalletStateSchema';

initSync({ module: readFileSync('vendor/siros-wallet-core/engine_adapter_wasm_bg.wasm') });
const vectors = process.env.WALLET_CORE_VECTORS;
const compact = 'urn:circuits:sha256:b2cf49f1575fdee4abb06eb03434cd88cb8651f6ad867aaa6a1f815e5b0b9189';
const origin = 'https://rp.example.com';

// Only the presenter authenticates a Request Object. The standalone search parses its envelope.
function request() {
	const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
	const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
	const header = encode({ typ: 'oauth-authz-req+jwt', alg: 'ES256', x5c: ['AA=='] });
	const payload = encode({
		response_type: 'vp_token', response_mode: 'dc_api.jwt', nonce: '0123456789abcdef',
		client_id: 'x509_san_dns:rp.example.com', expected_origins: [origin],
		dcql_query: { credentials: [{
			id: 'nym', format: 'zkp_req', meta: { source_format: 'mso_mdoc', doctype_value: 'eu.europa.ec.eudi.nym_auth.1' },
			_req: [{ fn_id: 'pseudonym', return: 'nym', params: { config: 'known-offender-matching-ssc', ver: 1, prf: 'aes-128' } }],
		}] },
		client_metadata: {
			jwks: { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: '1', alg: 'ECDH-ES', use: 'enc' }] },
			vp_formats_supported: { zkp_req: {
				proof_backend_values: ['longfellow-libzk-v2-compact-experimental'], system_id_values: [compact],
			} },
		},
	});
	return JSON.stringify({ request: [header, payload, Buffer.alloc(64).toString('base64url')].join('.') });
}

it.skipIf(!vectors)('applies the same live proof filter to search and review without opening secrets or starting a worker', async () => {
	const worker = vi.fn();
	vi.stubGlobal('Worker', worker);
	const time = vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 10, 18));
	const copy = (id: number, name: string) => ({
		credentialId: id, batchId: id, instanceId: 0, format: 'mso_mdoc', kid: 'key',
		credentialIssuerIdentifier: 'https://issuer.example/tenant', credentialConfigurationId: name,
		data: readFileSync(join(vectors!, name + '.mdoc'), 'utf8'),
	});
	const opening = vi.fn(() => [{ type: 'commitment', opening: 'secret' }]);
	const records = [copy(7, 'nym'), copy(8, 'nym'), copy(9, 'nym-pid')];
	const wallet = (eligible: number): CurrentSchema.WalletState => ({
		schemaVersion: 4, settings: { openidRefreshTokenMaxAgeInSeconds: '0' },
		credentialIssuanceSessions: [], presentations: [],
		credentials: records.map(c => c.credentialId !== eligible ? c : {
			...c, metadata: [{ type: 'auxiliary_data', get value() { return opening(); } }],
		}),
		keypairs: [{ kid: 'key', keypair: {
			kid: 'key', alg: 'ES256', did: 'did:key:x', publicKey: {}, privateKey: { d: 'secret' },
		} }],
	});
	let live = wallet(7);
	const store = {
		getUserHandleB64u: () => 'alice', isOpen: () => true, getCalculatedWalletState: () => live, getWalletSession: () => 1,
	};
	let systems = [compact];
	const inventory = createInventory(walletInventory(() => store, {
		proofs: browserProofSupport(() => store, [compact]), settings: () => ({ proof_systems: systems }),
	}));
	try {
		const dc = ['openid4vp-v1-signed', request(), origin] as const;
		const expected = [{ query: 'nym', ids: ['7'] }];
		expect(inventory.matchDcApi(...dc).candidates).toEqual(expected);
		const before = inventory.read();
		expect(before.result.credentials?.filter(c => c.format === 'zkp_req').map(c => c.id)).toEqual(['7']);
		live = wallet(8);
		expect(() => before.check(['7'])).toThrow('Approved wallet copy changed');
		expect(inventory.matchDcApi(...dc).candidates[0].ids).toEqual(['8']);
		systems = [];
		expect(inventory.matchDcApi(...dc).satisfiable).toBe(false);
		const pid = { credentials: [{
			id: 'pid', format: 'mso_mdoc', meta: { doctype_value: 'eu.europa.ec.eudi.pid.1' },
		}] } as Parameters<typeof inventory.match>[0];
		expect(inventory.match(pid).candidates).toEqual([{ query: 'pid', ids: ['9'] }]);
		const approved = inventory.read();
		expect(approved.key('9', 'ES256')).toBe('key');
		live.keypairs[0].keypair.publicKey.x = 'rotated';
		expect(() => approved.key('9', 'ES256')).toThrow('Approved wallet copy changed');
		for (const unused of [worker, opening]) expect(unused).not.toHaveBeenCalled();
	} finally {
		inventory.close();
		time.mockRestore();
		vi.unstubAllGlobals();
	}
});

const vct = 'urn:example:pid';
const query = { credentials: [{
	id: 'pid', format: 'dc+sd-jwt', meta: { vct_values: [vct] }, require_cryptographic_holder_binding: false,
}] };

function copy(credentialId = 7, claims = {}): CurrentSchema.WalletStateCredential {
	const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
	const header = encode({ alg: 'ES256', typ: 'dc+sd-jwt' });
	const issuer = 'https://issuer.example';
	const body = encode({ iss: issuer, vct, given_name: 'Example', ...claims });
	return {
		credentialId, batchId: 4, instanceId: credentialId, format: 'dc+sd-jwt', kid: '',
		credentialConfigurationId: vct, credentialIssuerIdentifier: issuer,
		data: [header, body, Buffer.alloc(64).toString('base64url')].join('.') + '~',
	};
}

function store(credentials: CurrentSchema.WalletStateCredential[]) {
	const state: CurrentSchema.WalletState = {
		schemaVersion: 4, settings: { openidRefreshTokenMaxAgeInSeconds: '0' },
		credentialIssuanceSessions: [], presentations: [], keypairs: [], credentials,
	};
	return {
		getUserHandleB64u: () => 'alice', isOpen: () => true, getCalculatedWalletState: () => state,
		getWalletSession: () => 1,
	};
}

it('registers once, reconciles changed copies and refuses withdrawn or replaced choices', () => {
	const register = vi.spyOn(WalletMatcher.prototype, 'register');
	const update = vi.spyOn(WalletMatcher.prototype, 'update');
	const remove = vi.spyOn(WalletMatcher.prototype, 'remove');
	const credentials = [
		copy(), { ...copy(8), kid: 'missing' }, copy(9, { exp: 1 }),
		copy(10, { status: { status_list: { idx: 0, uri: 'https://issuer.example/list' } } }),
	];
	const wallet = store(credentials);
	const inventory = createInventory(walletInventory(() => wallet));
	try {
		const before = inventory.read();
		expect(inventory.match(query).candidates).toEqual([{ query: 'pid', ids: ['7'] }]);
		credentials.push({ ...copy(11), data: 'unreadable' });
		before.check(['7']);
		expect(inventory.match(query).candidates[0].ids).toEqual(['7']);
		expect(update).toHaveBeenCalledOnce();
		credentials[0].data = 'unreadable';
		expect(() => before.check(['7'])).toThrow('Approved wallet copy changed');
		expect(inventory.match(query).satisfiable).toBe(false);
		expect(update).toHaveBeenCalledTimes(2);
		credentials.shift();
		inventory.read();
		expect(remove).toHaveBeenCalledWith('7');
		expect(register).toHaveBeenCalledOnce();
	} finally {
		inventory.close();
		vi.restoreAllMocks();
	}
});

it('pins the selected usage, locale, policy and unlock epoch while allowing unrelated changes', () => {
	const wallet = store([copy(), copy(8)]);
	const state = wallet.getCalculatedWalletState();
	const settings = { exhausted: { limit: 'all' as const, ids: [] as string[] } };
	let locale = 'en';
	const inventory = createInventory(walletInventory(() => wallet, {
		locales: () => [locale], settings: () => settings,
	}));
	try {
		const before = inventory.read();
		state.presentations.push({
			presentationId: 1, transactionId: 2, data: '', usedCredentialIds: [8], presentationTimestampSeconds: 1, audience: origin,
		});
		settings.exhausted.ids.push('8');
		before.check(['7']);
		state.presentations[0].usedCredentialIds.push(7);
		expect(() => before.check(['7'])).toThrow('Approved wallet copy changed');
		const fresh = inventory.read();
		settings.exhausted.ids.push('7');
		expect(() => fresh.check(['7'])).toThrow('Approved wallet copy changed');
		settings.exhausted.ids.pop();
		locale = 'de';
		expect(() => fresh.check(['7'])).toThrow('Review metadata changed');
		wallet.getWalletSession = () => 2;
		expect(() => inventory.read()).toThrow('Wallet session ended');
	} finally {
		inventory.close();
	}
});

it('detects an in-place change in the type metadata cache', () => {
	const wallet = store([copy()]);
	const base = 'https://issuer.example/base';
	const types: { key: string; text: string }[] = [];
	const inventory = createInventory(walletInventory(() => wallet, {
		metadata: () => ({ type_metadata: JSON.stringify({ vct, extends: base }) }),
		documents: () => ({ types }),
	}));
	try {
		expect(inventory.match(query).satisfiable).toBe(false);
		types.push({ key: base, text: JSON.stringify({ vct: base }) });
		expect(inventory.match(query).satisfiable).toBe(true);
		const before = inventory.read();
		types[0].text = JSON.stringify({ vct: base, display: [{ locale: 'en', name: 'Updated' }] });
		expect(() => before.check(['7'])).toThrow('Review metadata changed');
		types.splice(0);
		expect(inventory.match(query).satisfiable).toBe(false);
	} finally {
		inventory.close();
	}
});

it('rechecks validity when a queued key operation crosses an expiry boundary', () => {
	const now = Math.floor(Date.now() / 1000);
	const clock = vi.spyOn(Date, 'now').mockReturnValue(now * 1000);
	const wallet = store([copy(7, { exp: now + 60 })]);
	const inventory = createInventory(walletInventory(() => wallet));
	try {
		const approved = inventory.read();
		approved.check(['7']);
		clock.mockReturnValue((now + 61) * 1000);
		expect(() => approved.check(['7'])).toThrow('Approved wallet copy expired');
	} finally {
		clock.mockRestore();
		inventory.close();
	}
});
