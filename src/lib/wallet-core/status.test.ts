// Copyright 2026 SIROS Foundation. BSD 2-Clause License.
// @vitest-environment node
import { createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { expect, it, vi } from 'vitest';
import { initSync } from '@sirosfoundation/siros-wallet-core';
import { unlockedWallet } from '@/services/WalletStateView';
import { openWalletInventory } from './inventory';
import { present, type PresentationServices } from './present';

const vectors = process.env.WALLET_CORE_VECTORS;

it.skipIf(!vectors)('checks only plausible copies after trust and rechecks an expired selection before signing', async () => {
	initSync({ module: readFileSync('vendor/siros-wallet-core/engine_adapter_wasm_bg.wasm') });
	const read = (file: string) => readFileSync(join(vectors!, file));
	const holder = createPrivateKey({ key: read('test-signer.pk8'), type: 'pkcs8', format: 'der' });
	const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
	const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'blue', alg: 'ES256', use: 'sig' };
	const encode = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url');
	function issue(typ: string, payload: object) {
		const input = encode({ kid: jwk.kid, alg: jwk.alg, typ }) + '.' + encode(payload);
		return input + '.' + sign('sha256', Buffer.from(input), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
	}
	const issuer = 'https://issuer.example/tenant';
	const uri = 'https://status.example/list';
	const [jwt, ...disclosures] = read('personal-id.sd-jwt').toString().split('~');
	const claims = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString());
	const start = Math.floor(Date.now() / 1000);
	function copy(id: number, iss: string, vct: string) {
		const token = issue('dc+sd-jwt', {
			...claims, iss, vct, iat: start - 60, exp: start + 3600, status: { status_list: { uri: id === 1 ? uri : uri + id, idx: id } },
		});
		return {
			credentialId: id, batchId: id, instanceId: 0, format: 'dc+sd-jwt', kid: 'key',
			credentialIssuerIdentifier: iss, credentialConfigurationId: vct, data: [token, ...disclosures].join('~'),
		};
	}
	const { view } = unlockedWallet('alice', {
		schemaVersion: 4, settings: { openidRefreshTokenMaxAgeInSeconds: '0' },
		credentialIssuanceSessions: [], presentations: [], keypairs: [],
		credentials: [copy(1, issuer, claims.vct), copy(2, issuer, claims.vct), copy(3, 'https://other.example', 'urn:other')],
	});
	const inventory = await openWalletInventory(() => ({
		getUserHandleB64u: () => 'alice', isOpen: () => true, getCalculatedWalletState: () => view,
	}), { key: () => ({ status: 'signature', key_id: 'key', algorithm: 'ES256' }) });
	const events: string[] = [];
	let expire = false;
	let trusted = false;
	const time = vi.spyOn(Date, 'now').mockReturnValue(start * 1000);
	const services: PresentationServices = {
		signal: new AbortController().signal,
		pdp: { async evaluate() { events.push('trust'); return { trusted }; } },
		async fetch({ purpose, url }) {
			events.push(purpose + ' ' + url);
			const metadata = purpose === 'IssuerMetadata';
			const iat = Math.floor(Date.now() / 1000);
			const data = metadata ? JSON.stringify({ issuer, jwks: { keys: [jwk] } }) : issue('statuslist+jwt', {
				iss: issuer, sub: uri, iat, exp: iat + 1800, ttl: 300,
				status_list: { bits: 1, lst: deflateSync(Buffer.from([iat > start ? 2 : 0])).toString('base64url') },
			});
			return { status: 200, headers: ['Content-Type', metadata ? 'application/json' : 'application/statuslist+jwt'], body: Array.from(Buffer.from(data)) };
		},
		async review() { events.push('review'); return { plan: 0, slots: [[0]] }; },
		async authenticate() {
			events.push('authenticate');
			if (expire) time.mockReturnValue((start + 301) * 1000);
			return { completed_at: Math.floor(Date.now() / 1000), factors: [{ category: 'possession', holder: 'software' }] };
		},
		keys: { async signApproved(_kid, data) {
			events.push('sign');
			return sign('sha256', data, { key: holder, dsaEncoding: 'ieee-p1363' });
		} },
		heldError: vi.fn(), save: vi.fn(),
	};
	const run = () => present(inventory, {
		protocol: 'openid4vp-v1-unsigned', verifiedOrigin: 'https://verifier.example',
		data: JSON.stringify({ response_type: 'vp_token', response_mode: 'dc_api', nonce: 'xyz', dcql_query: JSON.parse(read('query.json').toString()) }),
		selection: [{ queryIndex: 0, credentialId: '1' }],
	}, services);
	const lookup = ['IssuerMetadata https://issuer.example/.well-known/jwt-vc-issuer/tenant', 'trust', 'StatusList ' + uri];
	try {
		await expect(run()).rejects.toBe('presentation_failed');
		expect(events.splice(0)).toEqual(['trust']);
		trusted = true;
		expect((await run()).status).toBe('presented');
		expect(events.splice(0)).toEqual(['trust', ...lookup, 'review', 'authenticate', 'sign']);
		expire = true;
		await expect(run()).rejects.toBe('presentation_failed');
		expect(events).toEqual(['trust', ...lookup, 'review', 'authenticate', ...lookup]);
		expect(services.save).toHaveBeenCalledOnce();
	} finally {
		inventory.close();
		time.mockRestore();
	}
});
