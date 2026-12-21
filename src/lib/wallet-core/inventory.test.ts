// Copyright 2026 SIROS Foundation. BSD 2-Clause License.
// @vitest-environment node
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { initSync } from '@sirosfoundation/siros-wallet-core';
import { proofAccess, unlockedWallet } from '@/services/WalletStateView';
import { openWalletInventory } from './inventory';
import { browserProofSupport } from './proofs';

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
	initSync({ module: readFileSync('vendor/siros-wallet-core/engine_adapter_wasm_bg.wasm') });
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
	const wallet = (eligible: number) => unlockedWallet('alice', {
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
		getUserHandleB64u: () => 'alice', isOpen: () => true, getCalculatedWalletState: () => live.view,
		...proofAccess(() => live),
	};
	const fetch = vi.fn();
	let systems = [compact];
	const inventory = await openWalletInventory(() => store, {
		proofs: browserProofSupport(() => store, [compact]), settings: () => ({ proof_systems: systems }),
	});
	try {
		const dc = ['openid4vp-v1-signed', request(), origin] as const;
		const operation = inventory.operation({ fetch, pdp: { evaluate: vi.fn(), resolve: vi.fn() } });
		await operation.refresh();
		const expected = [{ query: 'nym', ids: ['7'] }];
		expect(() => inventory.matchDcApi(dc[0], dc[1], origin + '/shop')).toThrow('Invalid website origin');
		expect(inventory.matchDcApi(...dc).candidates).toEqual(expected);
		expect(operation.matchDcApi(...dc).candidates).toEqual(expected);
		const before = operation.reading();
		for (const { credentials } of [before.result, inventory.read()]) {
			expect(credentials?.filter(c => c.format === 'zkp_req').map(c => c.id)).toEqual(['7']);
		}
		live = wallet(8);
		expect(() => before.check(['7'])).toThrow('Approved wallet copy changed');
		expect(operation.matchDcApi(...dc).candidates[0].ids).toEqual(['8']);
		systems = [];
		expect(inventory.matchDcApi(...dc).satisfiable).toBe(false);
		const pid = { credentials: [{
			id: 'pid', format: 'mso_mdoc', meta: { doctype_value: 'eu.europa.ec.eudi.pid.1' },
		}] } as Parameters<typeof inventory.match>[0];
		expect(inventory.match(pid).resolve('pid', 9).credentialId).toBe(9);
		expect(operation.match(pid).resolve('pid', 9).credentialId).toBe(9);
		for (const unused of [worker, opening, fetch]) expect(unused).not.toHaveBeenCalled();
	} finally {
		inventory.close();
		time.mockRestore();
		vi.unstubAllGlobals();
	}
});
