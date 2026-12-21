// @vitest-environment node
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { afterEach, expect, it, vi } from 'vitest';
import type { EngineHttpRequest } from '@sirosfoundation/siros-wallet-core';

vi.mock('@/lib/tenant', () => ({ DEFAULT_TENANT_ID: 'default', getTenantFromUrlPath: () => 'acme' }));
vi.mock('./load', async () => {
	const core = await import('@sirosfoundation/siros-wallet-core');
	const { readFile } = await import('node:fs/promises');
	const bytes = await readFile('node_modules/@sirosfoundation/siros-wallet-core/engine_adapter_wasm_bg.wasm');
	core.initSync({ module: new Uint8Array(bytes) });
	return { loadWalletCore: async () => core };
});

const request: EngineHttpRequest = {
	method: 'POST', url: 'https://verifier.example/submit', headers: [], body: [0, 255],
	purpose: 'DirectPost', max_response_bytes: 2, redirects: 'none', allow_plaintext: false, timeout_ms: 5000,
};

const template = parseEnv(readFileSync('.env.template', 'utf8'));
const relay = 'https://relay.example/ohttp';
const retrieve: EngineHttpRequest = {
	...request, purpose: 'RequestObject', url: 'https://verifier.example/request', method: 'GET', body: [],
};

async function setup(allowed = template.ALLOWED_TRANSPORTS, oblivious = false) {
	vi.resetModules();
	const meta = JSON.stringify({
		allowed_transports: allowed, transport_preference: template.TRANSPORT_PREFERENCE,
		wallet_backend_url: 'https://wallet.example/api/', ohttp_relay: relay,
	});
	vi.stubGlobal('window', {});
	vi.stubGlobal('document', { querySelector: () => ({ getAttribute: () => meta }) });
	const { walletNetwork } = await import('./network');
	vi.unstubAllGlobals();
	const send = vi.fn<typeof fetch>();
	vi.stubGlobal('fetch', send);
	const stop = new AbortController();
	const settings = { useOblivious: String(oblivious) };
	const session = {
		keystore: {
			isOpen: () => true, getUserHandleB64u: () => 'alice',
			getCalculatedWalletState: vi.fn().mockReturnValue({ settings }),
		},
		authTokens: {
			ensureBackendToken: vi.fn().mockResolvedValue({ raw: 'fixture', tenantId: 'acme', isExpired: () => false }),
			registerBackendTokenRejection: vi.fn(),
		},
		obliviousKeyConfig: oblivious ? {
			keyId: 1, kemId: 0x20, kdfId: 1, aeadId: 1,
			publicKey: Uint8Array.of(9, ...new Uint8Array(31)), pubHex: '09' + '00'.repeat(31),
		} : null,
	};
	return { send, stop, settings, ...walletNetwork(session, stop.signal) };
}

afterEach(() => { vi.unstubAllGlobals(); });

it('allows request retrieval and response posting in the template while keeping issuance on WebSocket', async () => {
	const { send, fetch } = await setup();
	expect((await import('@/config')).TRANSPORT_PREFERENCE).toEqual(['websocket']);
	send.mockImplementation(async () => new Response('ok'));
	await fetch(retrieve);
	await fetch(request);
	expect(send.mock.calls.map(([url, init]) => [String(url), init?.method])).toEqual([
		[retrieve.url, 'GET'], [request.url, 'POST'],
	]);
});

it.each([false, true])('honors WebSocket-only policy even with OHTTP set to %s', async oblivious => {
	const { send, fetch } = await setup('websocket', oblivious);
	await expect(fetch(retrieve)).rejects.toThrow('disabled');
	await expect(fetch(request)).rejects.toThrow('disabled');
	expect(send).not.toHaveBeenCalled();
});

it('sends only an encrypted envelope to the relay and stops when the relay fails', async () => {
	const { send, fetch } = await setup(template.ALLOWED_TRANSPORTS, true);
	send.mockResolvedValueOnce(new Response(null, { status: 503 }));
	await expect(fetch({ ...request, headers: ['Authorization', 'Bearer fixture'] })).rejects.toThrow('relay failed');
	expect(send).toHaveBeenCalledOnce();
	const [[url, init]] = send.mock.calls;
	expect(String(url)).toBe(relay);
	expect(new Headers(init?.headers).get('content-type')).toBe('message/ohttp-req');
	expect(new Headers(init?.headers).has('authorization')).toBe(false);
	expect(new TextDecoder().decode(init?.body as ArrayBuffer)).not.toContain('Bearer fixture');
});

it('binds AuthZEN to the current tenant and keeps wallet authorization off verifier requests', async () => {
	const { send, pdp, fetch } = await setup();
	send.mockResolvedValueOnce(Response.json({ decision: false }))
		.mockResolvedValueOnce(Response.json({ decision: true, context: { trust_metadata: { id: 'did:example:verifier' } } }))
		.mockResolvedValueOnce(new Response(Uint8Array.of(255, 0)));
	const verdict = await pdp.evaluate({ subject: 'https://verifier.example', key_material: [], resource_type: 'credential-verifier' });
	expect(verdict.trusted).toBe(false);
	const resolved = await pdp.resolve({ uri: 'did:example:verifier', resource_type: '' });
	expect(resolved.metadata).toEqual({ id: 'did:example:verifier' });
	expect((await fetch(request)).body).toEqual([255, 0]);
	const [evaluate, resolve, submit] = send.mock.calls;
	expect(String(evaluate[0])).toBe('https://wallet.example/api/v1/evaluate');
	expect(String(resolve[0])).toBe('https://wallet.example/api/v1/resolve');
	expect(new Headers(evaluate[1].headers).get('authorization')).toBe('Bearer fixture');
	expect(new Headers(resolve[1].headers).get('x-tenant-id')).toBe('acme');
	expect(new Headers(submit[1].headers).has('authorization')).toBe(false);
	expect(submit[1]).toMatchObject({ credentials: 'omit', redirect: 'error', body: Uint8Array.of(0, 255) });
});

it('bounds replies and stops before dispatch on relay unavailability or cancellation', async () => {
	const { send, fetch, stop, settings } = await setup();
	send.mockResolvedValueOnce(new Response('too large'));
	await expect(fetch(request)).rejects.toThrow('limit');
	settings.useOblivious = 'true';
	await expect(fetch(request)).rejects.toThrow('Oblivious');
	stop.abort();
	await expect(fetch(request)).rejects.toMatchObject({ name: 'AbortError' });
	expect(send).toHaveBeenCalledOnce();
});
