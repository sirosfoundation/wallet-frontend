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

async function setup(allowed = 'direct', oblivious = false, preference = template.TRANSPORT_PREFERENCE) {
	vi.resetModules();
	const meta = JSON.stringify({
		allowed_transports: allowed, transport_preference: preference,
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
			ensureBackendToken: vi.fn().mockResolvedValue({ raw: 'fixture', sub: 'alice', tenantId: 'acme', isExpired: () => false }),
			registerBackendTokenRejection: vi.fn(),
		},
		obliviousKeyConfig: oblivious ? {
			keyId: 1, kemId: 0x20, kdfId: 1, aeadId: 1,
			publicKey: Uint8Array.of(9, ...new Uint8Array(31)), pubHex: '09' + '00'.repeat(31),
		} : null,
	};
	const next = () => walletNetwork(session, new AbortController().signal);
	const methods = () => send.mock.calls.map(([, init]) => init?.method);
	return { send, stop, settings, session, next, methods, ...walletNetwork(session, stop.signal) };
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const form = 'response=example%2Btest&state=a+b';
const submit: EngineHttpRequest = {
	...request, headers: ['Content-Type', 'application/x-www-form-urlencoded'],
	body: Array.from(Buffer.from(form)), max_response_bytes: 1024,
};

const corsFirst = () => setup(template.ALLOWED_TRANSPORTS);

it('sends binary CWT directly with the template and never retries it through the text proxy', async () => {
	const { send, fetch, session } = await corsFirst();
	const cwt = { ...request, headers: ['Content-Type', 'application/cwt'] };
	send.mockResolvedValueOnce(new Response('ok')).mockRejectedValueOnce(new TypeError('CORS'));
	expect((await fetch(cwt)).status).toBe(200);
	await expect(fetch(cwt)).rejects.toThrow('CORS');
	expect(send).toHaveBeenCalledTimes(2);
	for (const [url, init] of send.mock.calls) {
		expect(String(url)).toBe(cwt.url);
		expect(init).toMatchObject({ method: 'POST', mode: 'cors', credentials: 'omit', body: Uint8Array.of(0, 255) });
		expect(new Headers(init?.headers).get('content-type')).toBe('application/cwt');
	}
	expect(session.authTokens.ensureBackendToken).not.toHaveBeenCalled();
});

it('switches before sending a form and never replays a POST whose response is unreadable', async () => {
	const { send, fetch, session } = await corsFirst();
	send.mockRejectedValueOnce(new TypeError('unreadable HEAD'))
		.mockResolvedValueOnce(Response.json({ status: 204, headers: {} }))
		.mockResolvedValueOnce(new Response(null, { status: 405 }))
		.mockRejectedValueOnce(new TypeError('unreadable POST'));
	expect(await fetch(submit)).toEqual({ status: 204, headers: [], body: [] });
	await expect(fetch({ ...submit, url: submit.url + '/other' })).rejects.toThrow('unreadable POST');
	expect(send.mock.calls.map(([url, init]) => [String(url), init?.method])).toEqual([
		[submit.url, 'HEAD'], ['https://wallet.example/api/proxy', 'POST'],
		[submit.url + '/other', 'HEAD'], [submit.url + '/other', 'POST'],
	]);
	const [[, probe], [, viaProxy], , [, direct]] = send.mock.calls;
	expect(probe?.body).toBeUndefined();
	expect(probe?.headers).toBeUndefined();
	expect(probe?.signal).toBe(viaProxy?.signal);
	expect(JSON.parse(new TextDecoder().decode(viaProxy?.body as Uint8Array))).toEqual({
		url: submit.url, method: 'POST', headers: { 'content-type': submit.headers[1] }, data: form,
	});
	expect(new TextDecoder().decode(direct?.body as Uint8Array)).toBe(form);
	expect(session.authTokens.ensureBackendToken).toHaveBeenCalledOnce();
});

it('checks single-use URLs before requesting them and limits fallback to unreadable public GETs', async () => {
	const { send, fetch, methods } = await corsFirst();
	const metadata = { ...retrieve, purpose: 'IssuerMetadata' } as const;
	send.mockResolvedValueOnce(new Response(null, { status: 204 }))
		.mockRejectedValueOnce(new TypeError('used'))
		.mockRejectedValueOnce(new TypeError('blocked'))
		.mockResolvedValueOnce(Response.json({ status: 200, headers: {}, data: {} }))
		.mockResolvedValueOnce(new Response(null, { status: 503 }))
		.mockResolvedValueOnce(new Response('too large'));
	await expect(fetch(retrieve)).rejects.toThrow('used');
	expect((await fetch(metadata)).body).toEqual([123, 125]);
	const other = { ...metadata, url: 'https://other.example/request' };
	expect((await fetch(other)).status).toBe(503);
	await expect(fetch(other)).rejects.toThrow('limit');
	expect(methods()).toEqual(['OPTIONS', 'GET', 'GET', 'POST', 'GET', 'GET']);
});

it('remembers the route across operations for five minutes without retaining a previous submission', async () => {
	const { fetch, send, next, methods } = await corsFirst();
	const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
	const success = () => Response.json({ status: 204, headers: {} });
	send.mockRejectedValueOnce(new TypeError('blocked')).mockResolvedValueOnce(success())
		.mockResolvedValueOnce(success()).mockResolvedValueOnce(new Response('ok'))
		.mockResolvedValueOnce(new Response(null, { status: 204 })).mockResolvedValueOnce(new Response('ok'));
	await fetch(submit);
	clock.mockReturnValue(299_000);
	const fresh = { ...submit, url: submit.url + '?id=2', body: Array.from(Buffer.from('response=new')) };
	await next().fetch(fresh);
	expect(JSON.parse(new TextDecoder().decode(send.mock.calls[2][1].body as Uint8Array))).toMatchObject({
		url: fresh.url, data: 'response=new',
	});
	await next().fetch({ ...retrieve, url: submit.url, purpose: 'IssuerMetadata' });
	clock.mockReturnValue(300_000);
	await next().fetch(submit);
	expect(methods()).toEqual(['HEAD', 'POST', 'POST', 'GET', 'HEAD', 'POST']);
});

it('keeps failed proxy requests out of memory and discards hints on session clear', async () => {
	const { fetch, send, session, next, methods } = await corsFirst();
	const { forgetCors } = await import('./cors');
	const metadata = { ...retrieve, purpose: 'IssuerMetadata' } as const;
	for (const status of [401, 200]) {
		send.mockRejectedValueOnce(new TypeError('blocked')).mockResolvedValueOnce(Response.json({ status, headers: {} }));
		expect((await fetch(metadata)).status).toBe(status);
	}
	forgetCors(session.authTokens);
	send.mockResolvedValueOnce(new Response('ok'));
	await next().fetch(metadata);
	expect(methods()).toEqual(['GET', 'POST', 'GET', 'POST', 'GET']);
});

it('stops on cancellation or privacy changes before choosing a route', async () => {
	const { send, fetch, settings, stop, session } = await corsFirst();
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

it('preserves raw image bytes and rejects malformed or oversized envelopes without replay', async () => {
	const { send, fetch } = await setup('websocket');
	send.mockResolvedValueOnce(new Response(Uint8Array.of(255, 0), { headers: { 'Content-Type': 'image/png' } }))
		.mockResolvedValueOnce(new Response('invalid'))
		.mockResolvedValueOnce(Response.json({ headers: {}, status: 200, data: '123' }));
	expect((await fetch({ ...retrieve, purpose: 'Logo', url: 'https://verifier.example/logo.png' })).body).toEqual([255, 0]);
	await expect(fetch(submit)).rejects.toThrow('Invalid wallet proxy response');
	await expect(fetch(retrieve)).rejects.toThrow('limit');
	expect(send).toHaveBeenCalledTimes(3);
});

it('never sends unsupported binary bodies, ambient headers or a request after account switch', async () => {
	const { session, send, fetch } = await setup('websocket');
	await expect(fetch({ ...submit, headers: ['Content-Type', 'application/cwt'] })).rejects.toThrow('binary');
	await expect(fetch({ ...submit, body: [255] })).rejects.toThrow();
	await expect(fetch({ ...retrieve, headers: ['Cookie', 'private'] })).rejects.toThrow('header');
	session.authTokens.ensureBackendToken.mockImplementationOnce(async () => {
		session.keystore.getUserHandleB64u = () => 'bob';
		return { raw: 'fixture', sub: 'alice', tenantId: 'acme', isExpired: () => false };
	});
	await expect(fetch(submit)).rejects.toThrow('session ended');
	expect(send).not.toHaveBeenCalled();
});

it('keeps explicit direct HTTP independent of the issuance engine', async () => {
	const { send, fetch } = await setup();
	expect((await import('@/config')).TRANSPORT_PREFERENCE).toEqual(['websocket']);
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

it('keeps direct-first and oblivious presentations local', async () => {
	for (const [oblivious, preference] of [[false, 'direct,websocket'], [true, 'websocket']] as const) {
		const { createRemote, send } = await setup('websocket,direct', oblivious, preference);
		expect(await createRemote()).toBeUndefined();
		expect(send).not.toHaveBeenCalled();
	}
});

const wmp = { version: '0.1', session_id: 'session' };
const extension = 'org.siros.wallet.presentation';

it('allows a missing engine only before link dispatch and only where direct is permitted', async () => {
	const { send, createRemote, session } = await corsFirst();
	send.mockResolvedValueOnce(new Response(null, { status: 404 }))
		.mockImplementationOnce(async (_, init) => {
			const { id, params } = JSON.parse(String(init.body));
			const capabilities = params.capabilities_offered;
			expect(capabilities[extension]).toEqual({ versions: [1] });
			expect(capabilities.transaction_data.versions).toContain(1);
			delete capabilities[extension];
			return Response.json({ jsonrpc: '2.0', id, result: { wmp, capabilities } });
		})
		.mockResolvedValueOnce(new Response(null, { status: 204 }))
		.mockResolvedValueOnce(new Response(null, { status: 401 }));
	expect(await createRemote()).toBeUndefined();
	expect(await createRemote()).toBeUndefined();
	await expect(createRemote()).rejects.toThrow();
	expect(session.authTokens.registerBackendTokenRejection).toHaveBeenCalledOnce();
	expect(send.mock.calls.map(([, init]) => JSON.parse(String(init.body)).method)).toEqual([
		'wmp.session.create', 'wmp.session.create', 'wmp.session.close', 'wmp.session.create',
	]);
	const remote = await setup('websocket');
	remote.send.mockResolvedValueOnce(new Response(null, { status: 404 }));
	await expect(remote.createRemote()).rejects.toThrow();
});

it.each(['valid', 'no permit', 'other session', 'other flow'])('binds WMP prompts to the session and parent (%s)', async mode => {
	const { createRemote, send } = await corsFirst();
	let stream: ReadableStreamDefaultController<Uint8Array>;
	const body = new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } });
	const sent: string[] = [];
	send.mockImplementation(async (url, init) => {
		if (init.method === 'GET') return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
		const { jsonrpc, method, params, id } = JSON.parse(String(init.body));
		sent.push(method);
		expect(String(url)).toBe('https://wallet.example/api/wmp');
		if (method === 'wmp.session.create') {
			return Response.json({ jsonrpc, id, result: { wmp, capabilities: params.capabilities_offered } });
		}
		if (method !== 'wmp.flow.start') return new Response(null, { status: 204 });
		const { flow_id, flow_type } = params;
		const payload = mode === 'no permit' ? { trusted: true } : { verifier_trust: 'permit' };
		const trust = { jsonrpc, method: 'wmp.flow.progress', params: { wmp, flow_id, step: 'trust_evaluated', payload } };
		const match = { jsonrpc, method, params: {
			wmp: mode === 'other session' ? { ...wmp, session_id: 'other' } : wmp,
			flow_id: 'child', flow_type: 'match',
			params: { parent_flow_id: mode === 'other flow' ? 'other' : flow_id, verifier_trust: 'permit' },
		} };
		const events = [trust, match].map((event, i) => 'id: ' + (i + 1) + '\ndata: ' + JSON.stringify(event) + '\n\n').join('');
		stream.enqueue(new TextEncoder().encode(events));
		return Response.json({ jsonrpc, id, result: { wmp, flow_id, flow_type } });
	});
	const channel = await createRemote();
	channel.failed.addEventListener('abort', () => void channel.cancel());
	const pending = channel.start('openid4vp://?request_uri=single-use');
	if (mode === 'valid') await expect(pending).resolves.toMatchObject({ sessionId: wmp.session_id });
	else await expect(pending).rejects.toThrow();
	await channel.cancel();
	stream.close();
	expect(sent).toEqual(['wmp.session.create', 'wmp.flow.start', 'wmp.flow.cancel', 'wmp.session.close']);
});
