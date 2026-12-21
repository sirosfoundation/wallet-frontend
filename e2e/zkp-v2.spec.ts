import { test, expect } from '@playwright/test';
import { build } from 'vite';
import svgr from 'vite-plugin-svgr';
import { createPrivateKey, sign } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { calculateJwkThumbprint } from 'jose';
import { cborDecode } from '@auth0/mdl/lib/cbor/index.js';

declare global {
	interface Window {
		present(input: unknown): Promise<Record<string, string[]>>;
	}
}

// After staging the wallet prover, set SIROS_WALLET_CORE_DIR and SIROS_VC_DIR to local
// checkouts and run pnpm test:e2e zkp-v2. Each output JSON can be replayed by VC.
const { SIROS_WALLET_CORE_DIR, SIROS_VC_DIR, SIROS_PROVER_DIR = 'public/wallet-prover' } = process.env;
const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'));
const encode = (hex: string) => Buffer.from(hex, 'hex').toString('base64url');

test('present the VC v2 request fixtures through the wallet worker', async ({ page, browser, browserName }, info) => {
	test.skip(!SIROS_WALLET_CORE_DIR || !SIROS_VC_DIR, 'Requires wallet-core and VC fixture checkouts');
	test.setTimeout(600_000);
	const cases = ['compact', 'item', 'compact-age', 'item-age', 'pid-age'].flatMap(p => [p, p + '-dc']);
	const fixture = (name: string) => read(join(SIROS_VC_DIR!, 'internal/nymauth/verifier/testdata/v2', name + '.json'));
	const clock = fixture('compact').now * 1000;

	// Build exactly the worker imported by the wallet. Only the worker clock is fixed.
	const bundle = await build({
		configFile: false, publicDir: false, plugins: [svgr()], logLevel: 'error',
		resolve: { alias: { '@': resolve('src') } },
		build: {
			write: false, target: 'esnext',
			rollupOptions: { input: resolve('e2e/zkp-v2.jsx'), output: { entryFileNames: 'app.js' } },
		},
	});
	if (!('output' in bundle)) throw new Error('Expected a single browser build');
	await page.route('**/*', route => {
		const url = new URL(route.request().url());
		if (url.origin !== 'http://127.0.0.1') return route.abort();
		const name = url.pathname.slice(1);
		if (!name) return route.fulfill({ contentType: 'text/html', body: '<body><script src="/app.js" type="module"></script>' });
		if (name.startsWith('wallet-prover/')) return route.fulfill({ path: join(SIROS_PROVER_DIR, name.slice('wallet-prover/'.length)) });
		const file = bundle.output.find(f => f.fileName === name);
		if (!file) return route.abort();
		const prefix = name.includes('worker-') ? 'Date.now=()=>' + clock + ';' : '';
		return route.fulfill({ contentType: 'text/javascript', body: prefix + (file.type === 'chunk' ? file.code : Buffer.from(file.source).toString()) });
	});

	const device: { sign?: (kid: string, data: number[]) => number[] } = {};
	await page.exposeFunction('signFixture', (kid: string, data: number[]) => device.sign!(kid, data));
	await page.goto('http://127.0.0.1/');
	for (const name of cases) await test.step(name, async () => {
		const { token: reference, ...request } = fixture(name);
		const compact = name.startsWith('compact');
		const vector = compact ? 'nym_auth_v0.7/nym_auth_v07_vectors'
			: 'nym_auth_v0.7_item/vectors_' + (name.startsWith('pid') ? 'pid' : 'item_iso');
		const data = read(join(SIROS_WALLET_CORE_DIR!, 'crates/siros-zkp-catalogues/src/testing/vectors', vector + '.json'));
		const at = compact ? { value_digest: { namespace: 'eu.nym_auth.v1', digest_id: 0 } } : { path: ['eu.nym_auth.v1', 'bsc'] };
		const opening = encode(data.holder_openings.secret_seed);
		const { x, y, d } = data.keys.device;
		const jwk = { kty: 'EC', crv: 'P-256', x: encode(x), y: encode(y) };
		const key = createPrivateKey({ format: 'jwk', key: { ...jwk, d: encode(d) } });
		const expectedKid = await calculateJwkThumbprint(jwk);
		let calls = 0;
		device.sign = (kid, bytes) => {
			expect(kid).toBe(expectedKid);
			expect(++calls).toBe(1);
			return [...sign('sha256', Buffer.from(bytes), { key, dsaEncoding: 'ieee-p1363' })];
		};
		const { token, elapsed } = await page.evaluate(async input => {
			const start = performance.now();
			const token = await window.present(input);
			return { token, elapsed: Math.round(performance.now() - start) };
		}, {
			...request, credential: encode(data.issuer_signed_cbor),
			auxiliary: { auxiliary_data: [{ type: 'commitment', alg: 'aes-128', ...at, opening }] },
			thumbprint: Buffer.from(request.thumbprint, 'base64').toString('base64url'),
		});
		expect(calls).toBe(1);
		const bytes = token[request.query.id][0];
		expect(bytes !== reference[request.query.id][0]).toBe(true);
		const proof = cborDecode(Buffer.from(bytes, 'base64url'));
		expect(proof.get('system_id')).toBe(request.system);
		expect(proof.has('proof_backend')).toBe(true);
		expect(proof.has('req_set')).toBe(!!request.query._req_sets);
		const nym = proof.get('results').get('nym');
		expect(nym && Buffer.from(nym).toString('hex')).toBe(request.pseudonym);
		console.log(`${browserName} ${browser.version()} ${name} ${elapsed} ms`);
		writeFileSync(info.outputPath(name + '.json'), JSON.stringify({ ...request, token }));
	});
});
