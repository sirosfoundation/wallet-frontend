// @vitest-environment node
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { afterEach, expect, it, vi } from 'vitest';
import type { EngineHttpRequest } from '@sirosfoundation/siros-wallet-core';

vi.mock('@/lib/tenant', () => ({ DEFAULT_TENANT_ID: 'default', getTenantFromUrlPath: () => 'acme' }));

const request: EngineHttpRequest = {
	method: 'POST', url: 'https://verifier.example/submit', headers: [], body: [0, 255],
	purpose: 'DirectPost', max_response_bytes: 2, redirects: 'none', allow_plaintext: false, timeout_ms: 5000,
};

const template = parseEnv(readFileSync('.env.template', 'utf8'));
const relay = 'https://relay.example/ohttp';
const retrieve: EngineHttpRequest = {
	...request, purpose: 'RequestObject', url: 'https://verifier.example/request', method: 'GET', body: [],
};

async function setup(allowed = 'direct', oblivious = false, mode?: string, preference = template.TRANSPORT_PREFERENCE) {
	vi.resetModules();
	const meta = JSON.stringify({
		allowed_transports: allowed, transport_preference: preference, wallet_engine_mode: mode,
		wallet_backend_url: 'https://wallet.example/api/', ohttp_relay: relay,
	});
	vi.stubGlobal('window', {});
	vi.stubGlobal('document', { querySelector: () => ({ getAttribute: () => meta }) });
	const { walletNetwork } = await import('./network');
	const { createRemote, localAvailable, presentationMode } = await import('./wmp');
	vi.unstubAllGlobals();
	const send = vi.fn<typeof fetch>();
	vi.stubGlobal('fetch', send);
	const stop = new AbortController();
	const settings = { useOblivious: String(oblivious) };
	const session = {
		keystore: {
			isOpen: () => true, getUserHandleB64u: () => 'alice', getWalletSession: () => 1,
			getCalculatedWalletState: vi.fn().mockReturnValue({ settings }),
		},
		authTokens: {
			ensureBackendToken: vi.fn().mockResolvedValue({ raw: 'fixture', sub: 'alice', tenantId: 'acme', isExpired: () => false }),
			registerBackendTokenRejection: vi.fn(),
		},
		obliviousKeyConfig: oblivious ? {
			keyId: 1, kemId: 0x20, kdfId: 1, aeadId: 1,
			publicKey: Uint8Array.of(9, ...new Uint8Array(31)), pubHex: '09' + '00'.repeat(31),
		} : null,
	};
	const current = () => session;
	return {
		send, stop, settings, session,
		createRemote: () => createRemote(current, stop.signal),
		presentationMode: () => presentationMode(current),
		localAvailable: () => localAvailable(current),
		...walletNetwork(current, stop.signal),
	};
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const form = 'response=example%2Btest&state=a+b';
const submit: EngineHttpRequest = {
	...request, headers: ['Content-Type', 'application/x-www-form-urlencoded'],
	body: Array.from(Buffer.from(form)), max_response_bytes: 1024,
};

it('preserves the engine mode in runtime configuration and refuses unknown modes', async () => {
	const { EnvConfigMapSchema, getMetaConfigFromEnvConfig } = await import('../../../config/config');
	const env = EnvConfigMapSchema.parse({ WALLET_ENGINE_MODE: 'local-first' });
	expect(getMetaConfigFromEnvConfig(env).wallet_engine_mode).toBe('local-first');
	expect(EnvConfigMapSchema.safeParse({ WALLET_ENGINE_MODE: 'direct' }).success).toBe(false);
});

it('defaults to remote for links independently of transport preference', async () => {
	expect(template.WALLET_ENGINE_MODE).toBe('remote');
	expect(template.ALLOWED_TRANSPORTS).toBe('websocket');
	const { presentationMode, localAvailable } = await setup(template.ALLOWED_TRANSPORTS);
	expect(presentationMode()).toBe('remote');
	expect(localAvailable()).toBe(false);
	const direct = await setup('websocket,direct', false, undefined, 'direct,websocket');
	expect(direct.presentationMode()).toBe('remote');
	expect(direct.localAvailable()).toBe(true);
});

it.each(['local', 'local-first', 'remote'])('honors explicit %s mode and live privacy settings', async mode => {
	const { presentationMode, localAvailable, settings, send, createRemote } = await setup('direct', false, mode);
	expect(presentationMode()).toBe(mode);
	expect(localAvailable()).toBe(true);
	settings.useOblivious = 'true';
	expect(presentationMode()).toBe('local');
	expect(localAvailable()).toBe(false);
	expect(await createRemote()).toBeUndefined();
	expect(send).not.toHaveBeenCalled();
});

it('can run locally through the proxy while local-first prefers WMP without direct access', async () => {
	const local = await setup('websocket', false, 'local');
	expect(local.localAvailable()).toBe(true);
	expect(await local.createRemote()).toBeUndefined();
	expect(local.send).not.toHaveBeenCalled();
	const first = await setup('websocket', false, 'local-first');
	expect(first.localAvailable()).toBe(false);
});

it('stops on cancellation or privacy changes before choosing a route', async () => {
	const { send, fetch, settings, stop, session } = await setup('websocket,direct');
	settings.useOblivious = 'true';
	await expect(fetch(submit)).rejects.toThrow('Oblivious');
	settings.useOblivious = 'false';
	send.mockImplementationOnce(async () => {
		stop.abort();
		throw new TypeError('cancelled');
	});
	await expect(fetch(submit)).rejects.toMatchObject({ name: 'AbortError' });
	expect(send).toHaveBeenCalledOnce();
	expect(session.authTokens.ensureBackendToken).not.toHaveBeenCalled();
});

it('uses the authenticated proxy for a signed request when direct access is disabled', async () => {
	const { send, fetch } = await setup('websocket');
	const type = 'application/oauth-authz-req+jwt';
	send.mockResolvedValueOnce(Response.json({ status: 200, headers: { 'Content-Type': type }, data: 'one.two.three' }));
	expect(await fetch({ ...retrieve, max_response_bytes: 1024 })).toEqual({
		status: 200, headers: ['content-type', type], body: Array.from(Buffer.from('one.two.three')),
	});
	const [[url, init]] = send.mock.calls;
	expect(String(url)).toBe('https://wallet.example/api/proxy');
	expect(init).toMatchObject({ method: 'POST', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' });
	expect(new Headers(init.headers).get('x-tenant-id')).toBe('acme');
	expect(JSON.parse(new TextDecoder().decode(init.body as Uint8Array))).toEqual({ url: retrieve.url, method: 'GET', headers: {} });
});

it('defaults to the proxy for WebSocket deployments and separates issuer and wallet authorization', async () => {
	const { send, fetch, session } = await setup('websocket');
	send.mockResolvedValueOnce(Response.json({
		status: 401, headers: { 'DPoP-Nonce': 'retry', 'Set-Cookie': 'drop' }, data: { error: 'use_dpop_nonce' },
	})).mockResolvedValueOnce(new Response(null, { status: 401 }));
	const reply = await fetch({ ...submit, purpose: 'Token', headers: [...submit.headers, 'Authorization', 'DPoP issuer', 'DPoP', 'proof'] });
	expect(reply).toEqual({ status: 401, headers: ['dpop-nonce', 'retry'], body: Array.from(Buffer.from('{"error":"use_dpop_nonce"}')) });
	const init = send.mock.calls[0][1]!;
	expect(new Headers(init.headers).get('authorization')).toBe('Bearer fixture');
	expect(JSON.parse(new TextDecoder().decode(init.body as Uint8Array)).headers).toEqual({
		'content-type': submit.headers[1], authorization: 'DPoP issuer', dpop: 'proof',
	});
	expect(session.authTokens.registerBackendTokenRejection).not.toHaveBeenCalled();
	await expect(fetch(submit)).rejects.toThrow('proxy request failed');
	expect(session.authTokens.registerBackendTokenRejection).toHaveBeenCalledOnce();
	expect(send).toHaveBeenCalledTimes(2);
});

it('stops on account switch during authorization', async () => {
	const { session, send, fetch } = await setup('websocket');
	session.authTokens.ensureBackendToken.mockImplementationOnce(async () => {
		session.keystore.getUserHandleB64u = () => 'bob';
		return { raw: 'fixture', sub: 'alice', tenantId: 'acme', isExpired: () => false };
	});
	await expect(fetch(submit)).rejects.toThrow('session ended');
	expect(send).not.toHaveBeenCalled();
});

it('keeps explicit direct HTTP independent of the issuance engine', async () => {
	const { send, fetch } = await setup();
	expect((await import('@/config')).TRANSPORT_PREFERENCE).toEqual(['websocket', 'direct']);
	send.mockImplementation(async () => new Response('ok'));
	await fetch(retrieve);
	await fetch(request);
	expect(send.mock.calls.map(([url, init]) => [String(url), init?.method])).toEqual([
		[retrieve.url, 'GET'], [request.url, 'POST'],
	]);
});

it('does not send requests when no transport is allowed', async () => {
	const { send, fetch } = await setup('unknown');
	await expect(fetch(retrieve)).rejects.toThrow('disabled');
	await expect(fetch(request)).rejects.toThrow('disabled');
	expect(send).not.toHaveBeenCalled();
});

it.each(['websocket', 'direct', 'websocket,direct'])('honors wallet privacy before any %s route or probe', async allowed => {
	const { send, fetch } = await setup(allowed, true);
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
	const core = await import('@sirosfoundation/siros-wallet-core');
	const bytes = readFileSync('node_modules/@sirosfoundation/siros-wallet-core/engine_adapter_wasm_bg.wasm');
	core.initSync({ module: new Uint8Array(bytes) });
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

it('keeps an oblivious session local even when WMP is configured', async () => {
	const { presentationMode, localAvailable, send, createRemote } = await setup('websocket', true, 'remote');
	expect(presentationMode()).toBe('local');
	expect(localAvailable()).toBe(true);
	expect(await createRemote()).toBeUndefined();
	expect(send).not.toHaveBeenCalled();
});

it('reads fresh state after a commit and stops on a new unlock of the same account', async () => {
	const { session, send, fetch } = await setup();
	const initial = session.keystore;
	session.keystore = { ...initial };
	initial.getCalculatedWalletState.mockReturnValue(null);
	session.keystore.getCalculatedWalletState = vi.fn().mockReturnValue({ settings: {} });
	send.mockResolvedValueOnce(new Response('ok'));
	expect((await fetch(retrieve)).status).toBe(200);
	session.keystore = { ...session.keystore, getWalletSession: () => 2 };
	await expect(fetch(retrieve)).rejects.toThrow('session ended');
	expect(send).toHaveBeenCalledOnce();
});

it('refuses another tenant before opening WMP or the authenticated proxy', async () => {
	const { session, send, createRemote, fetch } = await setup('websocket');
	session.authTokens.ensureBackendToken.mockResolvedValue({
		raw: 'fixture', sub: 'alice', tenantId: 'other', isExpired: () => false,
	});
	await expect(createRemote()).rejects.toThrow('session unavailable');
	await expect(fetch(submit)).rejects.toThrow('session unavailable');
	expect(send).not.toHaveBeenCalled();
});

it('checks current privacy settings again after WMP authorization', async () => {
	const { session, settings, send, createRemote } = await setup('websocket');
	session.authTokens.ensureBackendToken.mockImplementationOnce(async () => {
		settings.useOblivious = 'true';
		return { raw: 'fixture', sub: 'alice', tenantId: 'acme', isExpired: () => false };
	});
	await expect(createRemote()).rejects.toThrow('network changed');
	expect(send).not.toHaveBeenCalled();
});

it('distinguishes a missing WMP endpoint from rejected authorization', async () => {
	const { session, send, createRemote } = await setup('websocket');
	send.mockResolvedValueOnce(new Response(null, { status: 404 }))
		.mockResolvedValueOnce(new Response(null, { status: 401 }));
	expect(await createRemote()).toBeUndefined();
	await expect(createRemote()).rejects.toThrow();
	expect(session.authTokens.registerBackendTokenRejection).toHaveBeenCalledOnce();
	expect(send.mock.calls.map(([, init]) => JSON.parse(String(init.body)).method)).toEqual([
		'wmp.session.create', 'wmp.session.create',
	]);
});
