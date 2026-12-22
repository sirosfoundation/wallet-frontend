// Copyright 2026 SIROS Foundation. BSD 2-Clause License.
// @vitest-environment node
import { createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { afterEach, expect, it, vi } from 'vitest';
import { initSync, type WalletNetwork } from '@sirosfoundation/siros-wallet-core';
import { createInventory } from '@sirosfoundation/siros-wallet-core/inventory.js';
import { consumePresentationSignature, openWallet } from '@sirosfoundation/siros-wallet-core/session.js';
import { walletInventory } from '@/lib/wallet-core/inventory';

initSync({ module: readFileSync('vendor/siros-wallet-core/engine_adapter_wasm_bg.wasm') });
const vectors = process.env.WALLET_CORE_VECTORS;
const read = (file: string) => readFileSync(join(vectors!, file));
const issuer = 'https://issuer.example/tenant';
const list = (id: number) => 'https://status.example/list/' + id;
const start = Math.floor(Date.now() / 1000);
afterEach(() => vi.restoreAllMocks());

function fixture() {
	const time = vi.spyOn(Date, 'now').mockReturnValue(start * 1000);
	const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
	const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'blue', alg: 'ES256', use: 'sig' };
	const encode = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url');
	function issue(typ: string, payload: object) {
		const input = encode({ kid: jwk.kid, alg: jwk.alg, typ }) + '.' + encode(payload);
		return input + '.' + sign('sha256', Buffer.from(input), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
	}
	const [jwt, ...disclosures] = read('personal-id.sd-jwt').toString().split('~');
	const claims = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString());
	function copy(id: number) {
		const token = issue('dc+sd-jwt', {
			...claims, iss: issuer, iat: start - 60, exp: start + 3600, status: { status_list: { uri: list(id), idx: 1 } },
		});
		return {
			credentialId: id, batchId: id, instanceId: 0, format: 'dc+sd-jwt', kid: 'key',
			credentialIssuerIdentifier: issuer, credentialConfigurationId: claims.vct, data: [token, ...disclosures].join('~'),
		};
	}
	const state = {
		schemaVersion: 4, settings: { openidRefreshTokenMaxAgeInSeconds: '0' },
		credentialIssuanceSessions: [], presentations: [], keypairs: [], credentials: [copy(1), copy(2)],
	};
	const source = walletInventory(() => ({
		getUserHandleB64u: () => 'alice', getWalletSession: () => 1, isOpen: () => true, getCalculatedWalletState: () => state,
	}), { key: () => ({ status: 'signature', key_id: 'key', algorithm: 'ES256' }) });

	const events: string[] = [];
	const reply = { revoked: false, trusted: true, ttl: 300 as number | undefined, pause: undefined as Promise<void> | undefined };
	const network: WalletNetwork = {
		pdp: { async evaluate() { events.push('trust'); return { trusted: reply.trusted }; } },
		async fetch({ purpose, url }) {
			const metadata = purpose === 'IssuerMetadata';
			events.push(metadata ? purpose : url);
			const iat = Math.floor(Date.now() / 1000);
			const data = metadata ? JSON.stringify({ issuer, jwks: { keys: [jwk] } }) : issue('statuslist+jwt', {
				iss: issuer, sub: url, iat, ttl: reply.ttl,
				status_list: { bits: 1, lst: deflateSync(Buffer.from([reply.revoked ? 2 : 0])).toString('base64url') },
			});
			if (!metadata) await reply.pause;
			return { status: 200, headers: ['Content-Type', metadata ? 'application/json' : 'application/statuslist+jwt'], body: Array.from(Buffer.from(data)) };
		},
	};
	return { source, events, network, reply, time, state, query: JSON.parse(read('query.json').toString()) };
}

it.skipIf(!vectors)('requires trusted, bounded, signed evidence even when the local holder key is available', async () => {
	const { source, network, reply, events, query, state, time } = fixture();
	const inventory = createInventory(source);
	try {
		const eligible = () => inventory.match(query).satisfiable;
		expect(eligible()).toBe(false);
		expect(events).toEqual([]);
		reply.trusted = false;
		await inventory.refreshStatus(network);
		expect(eligible()).toBe(false);
		expect(events.splice(0)).toEqual(['IssuerMetadata', 'trust']);
		reply.trusted = true;
		reply.ttl = undefined;
		await inventory.refreshStatus(network);
		expect(eligible()).toBe(false);
		time.mockReturnValue((start + 1) * 1000);
		reply.ttl = 300;
		await inventory.refreshStatus(network);
		expect(eligible()).toBe(true);
		events.length = 0;
		await inventory.refreshStatus(network, undefined, true);
		expect(events).toEqual([]);
		time.mockReturnValue((start + 301) * 1000);
		expect(eligible()).toBe(false);
		await inventory.refreshStatus(network, undefined, true);
		expect(eligible()).toBe(true);
		state.credentials[0].credentialIssuerIdentifier = 'https://other.example';
		state.credentials[1].data = 'replaced';
		expect(eligible()).toBe(false);
	} finally {
		inventory.close();
	}
});

it.skipIf(!vectors)('keeps fresh revocation when an earlier background reply finishes last', async () => {
	const { source, network, reply, events, query, state, time } = fixture();
	state.credentials.splice(1);
	const inventory = createInventory(source);
	let resume!: () => void;
	reply.pause = new Promise(resolve => { resume = resolve; });
	try {
		const pending = inventory.refreshStatus(network);
		await vi.waitFor(() => expect(events).toContain(list(1)));
		reply.pause = undefined;
		time.mockReturnValue((start + 1) * 1000);
		reply.revoked = true;
		await inventory.refreshStatus(network);
		resume();
		await pending;
		expect(inventory.match(query).omitted).toContainEqual({ id: '1', reason: 'revoked' });
	} finally {
		resume();
		inventory.close();
	}
});

it.skipIf(!vectors)('rejects a late status reply after disposal', async () => {
	const { source, network, reply, events } = fixture();
	const inventory = createInventory(source);
	let resume!: () => void;
	reply.pause = new Promise(resolve => { resume = resolve; });
	const pending = inventory.refreshStatus(network);
	await vi.waitFor(() => expect(events.length).toBe(3));
	inventory.close();
	resume();
	await expect(pending).rejects.toThrow('Wallet session ended');
	expect(events).toHaveLength(3);
});

it.skipIf(!vectors)('reviews offline and refreshes only an authenticated selection if evidence expires before signing', async () => {
	const { source, events, network, reply, time, query } = fixture();
	const holder = createPrivateKey({ key: read('test-signer.pk8'), type: 'pkcs8', format: 'der' });
	let expire = false;
	const wallet = openWallet({
		account: source.account, inventory: source, check: () => source.check!(), network: () => network,
		async authenticate() {
			events.push('authenticate');
			if (expire) time.mockReturnValue((start + 301) * 1000);
			return { completed_at: Math.floor(Date.now() / 1000), factors: [{ category: 'possession', holder: 'software' }] };
		},
		async sign(request) {
			events.push('sign');
			return sign('sha256', consumePresentationSignature(request), { key: holder, dsaEncoding: 'ieee-p1363' });
		},
	});
	const run = () => wallet.present({
		protocol: 'openid4vp-v1-unsigned', verifiedOrigin: 'https://verifier.example',
		data: JSON.stringify({ response_type: 'vp_token', response_mode: 'dc_api', nonce: 'xyz', dcql_query: query }),
		selection: [{ queryIndex: 0, credentialId: '1' }],
	}, {
		async review() { events.push('review'); return { plan: 0, slots: [[0]] }; },
		heldError: async () => ({ act: 'dismiss' }),
		deliver() { events.push('deliver'); },
	});
	try {
		expect((await run()).status).toBe('cancelled');
		expect(events.splice(0)).toEqual(['trust']);
		await wallet.refreshStatus();
		expect(events.splice(0).sort()).toEqual(['IssuerMetadata', 'trust', list(1), list(2)].sort());
		expect((await run()).status).toBe('presented');
		expect(events.splice(0)).toEqual(['trust', 'review', 'authenticate', 'sign', 'deliver']);
		expire = true;
		reply.revoked = true;
		await expect(run()).rejects.toMatchObject({ code: 'presentation_failed' });
		expect(events).toEqual(['trust', 'review', 'authenticate', 'IssuerMetadata', 'trust', list(1)]);
	} finally {
		await wallet.dispose();
	}
});

it.skipIf(!vectors)('checks the approved revision before contacting an issuer for an expired copy', async () => {
	const { source, events, network, time, state } = fixture();
	const inventory = createInventory(source);
	try {
		await inventory.refreshStatus(network);
		const shown = inventory.read();
		time.mockReturnValue((start + 301) * 1000);
		state.credentials[0].credentialIssuerIdentifier = 'https://other.example';
		events.length = 0;
		await expect(shown.refreshStatus(network, ['1'])).rejects.toThrow('Approved wallet copy changed');
		expect(events).toEqual([]);
	} finally {
		inventory.close();
	}
});

it.skipIf(!vectors)('does not cache a late result from an interrupted refresh', async () => {
	const { source, events, network, reply, query } = fixture();
	const inventory = createInventory(source);
	const controller = new AbortController();
	let resume!: () => void;
	reply.pause = new Promise(resolve => { resume = resolve; });
	try {
		const pending = inventory.refreshStatus(network, () => controller.signal.throwIfAborted());
		await vi.waitFor(() => expect(events.length).toBe(3));
		controller.abort(new Error('Stopped'));
		resume();
		await expect(pending).rejects.toThrow('Stopped');
		expect(inventory.match(query).satisfiable).toBe(false);
	} finally {
		resume();
		inventory.close();
	}
});
