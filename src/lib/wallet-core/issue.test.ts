// Copyright 2026 SIROS Foundation. BSD 2-Clause License.
// @vitest-environment node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { calculateJwkThumbprint, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { proofAccess, unlockedWallet } from '@/services/WalletStateView';
import init from '@sirosfoundation/siros-wallet-core';
import { localProofs, protectedOpening, type OID4VCIFlowResult } from '@/lib/openid-flow/types/OID4VCITypes';
import { issue, prepareRemoteIssuance, type IssuanceServices } from './issue';

const vectors = process.env.WALLET_CORE_VECTORS;

it.skipIf(!vectors).each([
	['nym', 'eu.europa.ec.eudi.nym_auth.1'],
	['nym-pid', 'eu.europa.ec.eudi.pid.1'],
])('checks the protected opening of %s against the selected credential in WASM', async (name, doctype) => {
	await init({ module_or_path: readFileSync('vendor/siros-wallet-core/engine_adapter_wasm_bg.wasm') });
	const read = (suffix: string) => readFileSync(join(vectors!, name + suffix), 'utf8');
	const data = read('.mdoc');
	const thumbprint = read('.thumbprint');
	const [opening] = JSON.parse(read('.auxiliary.json'));
	const { opening: encoded, ...descriptor } = opening;
	const expected = Buffer.from(encoded, 'base64url');
	const issuer = 'https://issuer.example/tenant', format = 'mso_mdoc';
	const receipt: OID4VCIFlowResult = {
		success: true, credentialIssuerIdentifier: issuer,
		credentials: [{ credential: data, credentialConfigurationId: 'nym', [protectedOpening]: [opening] }],
		[localProofs]: new Map([['nym', { issuer, account: 'alice', keys: [{ key_id: 'key', thumbprint }] }]]),
	};
	const prepare = () => prepareRemoteIssuance(receipt, {
		account: 'alice', check() {}, review: async () => ['nym'], fetch: vi.fn(),
		pdp: { evaluate: async () => ({ trusted: true }), resolve: async () => ({ metadata: {
			credential_issuer: issuer, credential_configurations_supported: {
				nym: { format, doctype, auxiliary_data_supported: { to_wallet: [descriptor] } },
			},
		} }) },
	}, { parse: vi.fn().mockResolvedValue({
		success: true, value: { metadata: { credential: { format, doctype }, issuer: { id: issuer } } },
	}) }, vi.fn());
	const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-18T12:00:00Z'));
	const { copies } = await prepare().finally(() => clock.mockRestore());
	const wallet = unlockedWallet('alice', {
		schemaVersion: 4, settings: { openidRefreshTokenMaxAgeInSeconds: '0' },
		credentials: [{ ...copies[0], credentialId: 7 }],
		keypairs: [], presentations: [], credentialIssuanceSessions: [],
	});
	const vault = proofAccess(() => wallet);
	const { signal } = new AbortController();
	expect(JSON.stringify(wallet.view)).not.toContain(opening.opening);
	const seed = await vault.readProofSeed('alice', '7', signal);
	expect(Buffer.from(seed)).toEqual(expected);
	seed.fill(0);
	expected[0] ^= 1;
	opening.opening = expected.toString('base64url');
	await expect(vault.readProofSeed('alice', '7', signal)).rejects.toMatchObject({ declined: true });
	delete receipt.credentials![0][protectedOpening];
	await expect(prepare()).rejects.toMatchObject({ declined: true });
});

it.each([
	{ format: 'jwt_vc_json', type: ['VerifiableCredential', 'Degree'] },
	{ format: 'vc+jwt', type: ['VerifiableCredential', 'Degree'] },
	{ format: 'ldp_vc', type: ['VerifiableCredential', 'Degree'] },
])('uses the parsed $format for a completion without a format hint', async credential => {
	const issuer = { id: 'https://issuer.example' };
	const parser = { parse: vi.fn().mockResolvedValue({ success: true, value: { metadata: { credential, issuer } } }) };
	const lookup = vi.fn().mockResolvedValue('holder');
	const { copies } = await prepareRemoteIssuance({
		success: true, credentialIssuerIdentifier: issuer.id, selectedCredentialConfigurationId: 'config',
		credentials: [{ credential: 'copy' }],
	}, {
		account: 'test', check() {}, review: async () => ['config'], fetch: vi.fn(),
		pdp: { evaluate: vi.fn(), resolve: async () => ({ metadata: {
			credential_issuer: issuer.id, credential_configurations_supported: { config: credential },
		} }) },
	}, parser, lookup);
	expect(copies).toMatchObject([{
		format: credential.format, data: 'copy', credentialIssuerIdentifier: issuer.id, credentialConfigurationId: 'config',
	}]);
	expect(lookup).not.toHaveBeenCalled();
});

it.skipIf(!vectors)('stores only an approved mdoc after checking its signer, document type and proof key', async () => {
	const fixture = (name: string) => readFileSync(join(vectors!, name));
	await init({ module_or_path: readFileSync('vendor/siros-wallet-core/engine_adapter_wasm_bg.wasm') });
	const key = await crypto.subtle.importKey('pkcs8', fixture('test-signer.pk8'),
		{ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
	const { kty, crv, x, y } = await crypto.subtle.exportKey('jwk', key);
	const issuer = 'https://issuer.example/tenant';
	const doctype = 'org.iso.18013.5.1.mDL';
	const credential = fixture('driving-licence.mdoc').toString();
	const offer = 'openid-credential-offer:?credential_offer=' + encodeURIComponent(JSON.stringify({
		credential_issuer: issuer, credential_configuration_ids: ['licence'],
		grants: { 'urn:ietf:params:oauth:grant-type:pre-authorized_code': { 'pre-authorized_code': 'synthetic' } },
	}));
	const endpoints = new Map<string, unknown>([
		['https://issuer.example/.well-known/openid-credential-issuer/tenant', {
			credential_issuer: issuer, authorization_servers: ['https://as.example'],
			credential_endpoint: issuer + '/credential',
			credential_configurations_supported: { licence: {
				scope: 'licence', format: 'mso_mdoc', doctype,
				proof_types_supported: { jwt: { proof_signing_alg_values_supported: ['ES256'] } },
			} },
		}],
		['https://as.example/.well-known/oauth-authorization-server', {
			issuer: 'https://as.example', token_endpoint: 'https://as.example/token',
		}],
		['https://as.example/token', { token_type: 'Bearer', access_token: 'synthetic', c_nonce: 'nonce' }],
		[issuer + '/credential', { credentials: [{ credential }] }],
	]);
	const events: string[] = [];
	let acceptSigner = false;
	const services: IssuanceServices = {
		account: 'test', signal: new AbortController().signal, check() {},
		async fetch({ url }) {
			if (!endpoints.has(url)) throw new Error('Unexpected endpoint');
			if (url.endsWith('/token')) events.push('redeem');
			const body = Array.from(new TextEncoder().encode(JSON.stringify(endpoints.get(url))));
			return { status: 200, headers: ['Content-Type', 'application/json'], body };
		},
		pdp: { async evaluate(request) {
			if (request.resource_type !== 'mdoc-issuer-auth') return { trusted: true };
			events.push('trust');
			expect(request.context).toEqual({ doc_type: doctype });
			return { trusted: acceptSigner };
		} },
		keys: {
			async generateKeypairs() { return [{ kid: 'holder', publicKey: { kty, crv, x, y } }]; },
			async signApproved(kid, data, _algorithm, check) {
				check();
				expect(kid).toBe('holder');
				events.push('sign');
				return new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new Uint8Array(data)));
			},
		},
		async review(prompt) {
			expect(prompt.issuer).toBe(issuer);
			expect(prompt.configurations).toMatchObject([{ id: 'licence', doc_type: doctype }]);
			events.push('review');
			return ['licence'];
		},
		async txCode() { throw new Error('Unexpected code request'); },
		async save(copies) {
			expect(copies).toMatchObject([{ kid: 'holder', format: 'mso_mdoc', data: credential,
				credentialIssuerIdentifier: issuer, credentialConfigurationId: 'licence' }]);
			events.push('save');
		},
	};
	await expect(issue(offer, services)).rejects.toBeDefined();
	expect(events).toEqual(['review', 'redeem', 'sign', 'trust']);
	events.length = 0;
	acceptSigner = true;
	expect((await issue(offer, services)).status).toBe('issued');
	expect(events).toEqual(['review', 'redeem', 'sign', 'trust', 'save']);
});

it.skipIf(!vectors)('checks a WebSocket mdoc against the approved issuer and the actual local proof key', async () => {
	await init({ module_or_path: readFileSync('vendor/siros-wallet-core/engine_adapter_wasm_bg.wasm') });
	const issuer = 'https://issuer.example/tenant';
	const format = 'mso_mdoc', doctype = 'org.iso.18013.5.1.mDL';
	const credential = readFileSync(join(vectors!, 'driving-licence.mdoc'), 'utf8');
	const thumbprint = readFileSync(join(vectors!, 'driving-licence.thumbprint'), 'utf8').trim();
	const holder = { account: 'alice', issuer, keys: [{ key_id: 'device-key', thumbprint }] };
	const receipt: OID4VCIFlowResult = {
		success: true, credentialIssuerIdentifier: issuer, flowId: 'flow',
		credentials: [{ credential, credentialConfigurationId: 'licence',
			credentialMetadata: { display: [{ name: 'Driving licence' }], secret_seed: 'private' } }],
		[localProofs]: new Map([['licence', holder]]),
	};
	const configuration = { format, doctype, proof_types_supported: { jwt: {} } };
	const evaluate = vi.fn().mockResolvedValue({ trusted: true });
	const review = vi.fn().mockResolvedValue(['licence']);
	const parser = { parse: vi.fn().mockResolvedValue({
		success: true, value: { metadata: { credential: { format, doctype }, issuer: { id: issuer } } },
	}) };
	const prepare = (value: OID4VCIFlowResult) => prepareRemoteIssuance(value, {
		account: 'alice', check() {}, review, fetch: vi.fn(),
		pdp: { evaluate, resolve: async () => ({ metadata: {
			credential_issuer: issuer, credential_configurations_supported: { licence: configuration },
		} }) },
	}, parser, vi.fn(() => { throw new Error('must use verified key'); }));
	const { copies } = await prepare(receipt);
	expect(copies).toMatchObject([{ kid: 'device-key', format, data: credential }]);
	expect(JSON.stringify(copies[0].metadata)).toContain('Driving licence');
	expect(JSON.stringify(copies[0].metadata)).not.toContain('private');
	expect(review).toHaveBeenCalledWith({ issuer, configurations: [expect.objectContaining({ id: 'licence', doc_type: doctype })] });
	expect(evaluate).toHaveBeenCalledWith(expect.objectContaining({ subject: issuer, resource_type: 'mdoc-issuer-auth' }));
	evaluate.mockResolvedValueOnce({ trusted: false });
	await expect(prepare(receipt)).rejects.toBeDefined();
	for (const change of [{ account: 'bob' }, { issuer: 'https://other.example' },
		{ keys: [{ key_id: 'substitute', thumbprint: 'wrong' }] }]) {
		await expect(prepare({ ...receipt, [localProofs]: new Map([['licence', { ...holder, ...change }]]) })).rejects.toBeDefined();
	}
	await expect(prepare({ ...receipt, [localProofs]: undefined })).rejects.toBeDefined();
	review.mockResolvedValueOnce(null);
	await expect(prepare(receipt)).rejects.toBeDefined();
});

it('verifies a WebSocket SD-JWT with discovered issuer keys and rejects a substituted signer', async () => {
	await init({ module_or_path: readFileSync('vendor/siros-wallet-core/engine_adapter_wasm_bg.wasm') });
	const issuer = 'https://issuer.example/tenant';
	const config = { format: 'dc+sd-jwt', vct: 'urn:pid' };
	const signer = await generateKeyPair('ES256');
	const holder = await exportJWK((await generateKeyPair('ES256')).publicKey);
	const thumbprint = await calculateJwkThumbprint(holder);
	const credential = await new SignJWT({ vct: config.vct, cnf: { jwk: holder } })
		.setProtectedHeader({ alg: 'ES256', typ: config.format }).setIssuer(issuer)
		.setIssuedAt().setExpirationTime('5m').sign(signer.privateKey) + '~';
	let jwk = await exportJWK(signer.publicKey);
	const evaluate = vi.fn().mockResolvedValue({ trusted: true });
	const prepare = () => prepareRemoteIssuance({
		success: true, credentialIssuerIdentifier: issuer,
		credentials: [{ credential, credentialConfigurationId: 'pid' }],
		[localProofs]: new Map([['pid', { issuer, account: 'alice', keys: [{ key_id: 'handle', thumbprint }] }]]),
	}, {
		account: 'alice', check() {}, review: async () => ['pid'],
		pdp: { evaluate, resolve: async () => ({ metadata: {
			credential_issuer: issuer, credential_configurations_supported: { pid: config },
		} }) },
		async fetch({ url }) {
			expect(url).toBe('https://issuer.example/.well-known/jwt-vc-issuer/tenant');
			const body = Array.from(new TextEncoder().encode(JSON.stringify({ issuer, jwks: { keys: [jwk] } })));
			return { status: 200, headers: ['Content-Type', 'application/json'], body };
		},
	}, { parse: vi.fn().mockResolvedValue({
		success: true, value: { metadata: { credential: config, issuer: { id: issuer } } },
	}) }, vi.fn());
	expect((await prepare()).copies).toMatchObject([{ kid: 'handle' }]);
	jwk = holder;
	await expect(prepare()).rejects.toBeDefined();
	expect(evaluate).toHaveBeenCalledOnce();
});
