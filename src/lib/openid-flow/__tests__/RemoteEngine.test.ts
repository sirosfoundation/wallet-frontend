// @vitest-environment node
/**
 * RemoteEngine: siros-wallet-core's engine server as a WasmEngine. Its asks
 * arrive as child wmp.flow.start notifications on the event stream, and are
 * answered through the host callbacks with wmp.flow.complete / wmp.flow.error.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createRemoteEngine, REMOTE_ENGINE_SESSION_KEY } from '../wasm/RemoteEngine';
import type { EngineHost, WasmEngineConfig } from '../wasm/WasmEngine';

vi.mock('@/logger', () => ({
	logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const RPC = 'https://wallet.test/wmp-engine/wmp';
type Msg = { jsonrpc: '2.0'; id?: string | number; method?: string; params?: any; result?: any; error?: any };

/** The engine server: answers POSTs and pushes events on one SSE stream. */
class FakeServer {
	private controller: ReadableStreamDefaultController<Uint8Array> | null = null;
	private nextEventId = 1;
	posts: Msg[] = [];
	streamUrls: string[] = [];
	streamHeaders: Record<string, string>[] = [];
	/** Answers the next event-stream GET with this status instead (404: the session is gone). */
	nextStreamStatus = 200;
	onPost: (m: Msg) => Promise<unknown> | unknown = (m) => m.method === 'wmp.session.create'
		? { wmp: { version: '0.1', session_id: 'ses-1' }, capabilities: { flows: {} } }
		: {};

	push(msg: Msg): void {
		this.controller?.enqueue(new TextEncoder().encode(`id: ${this.nextEventId++}\nevent: wmp\ndata: ${JSON.stringify(msg)}\n\n`));
	}

	answers(): Msg[] {
		return this.posts.filter((p) => p.method === 'wmp.flow.complete' || p.method === 'wmp.flow.error');
	}

	fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const url = String(input);
		if (init?.method === 'GET' && url.split('?')[0] === `${RPC}/events`) {
			this.streamUrls.push(url);
			this.streamHeaders.push((init?.headers ?? {}) as Record<string, string>);
			if (this.nextStreamStatus !== 200) {
				const status = this.nextStreamStatus;
				this.nextStreamStatus = 200;
				return new Response('', { status });
			}
			const stream = new ReadableStream<Uint8Array>({ start: (c) => { this.controller = c; } });
			return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
		}
		const msg = JSON.parse(String(init?.body)) as Msg;
		this.posts.push(msg);
		const result = await this.onPost(msg);
		if (msg.id === undefined) return new Response('', { status: 202 });
		return new Response(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }), { status: 200 });
	};
}

const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));

function ask(childId: string, flowType: string, params: Record<string, unknown>): Msg {
	return { jsonrpc: '2.0', method: 'wmp.flow.start', params: { wmp: { version: '0.1', session_id: 'ses-1' }, flow_id: childId, flow_type: flowType, params } };
}

describe('RemoteEngine', () => {
	let server: FakeServer;
	let host: EngineHost;
	let notifications: string[];
	let config: WasmEngineConfig;

	beforeEach(() => {
		server = new FakeServer();
		notifications = [];
		host = {
			sign: vi.fn(async () => ({ signature: [1, 2, 3] })),
			signingKey: vi.fn(async () => ({ jwk: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' } })),
			dpopProof: vi.fn(async () => ({ proof: 'dpop.jwt' })),
			attestation: vi.fn(async () => { throw new Error('no attestation here'); }),
			txCode: vi.fn(async () => '123456'),
			openAuthorization: vi.fn(async () => {}),
		};
		config = {
			fetch: vi.fn(),
			pdp: { evaluate: vi.fn() },
			host,
			onNotification: (text) => notifications.push(text),
		};
	});

	const engine = () => createRemoteEngine({ rpcUrl: RPC, getToken: () => 'tok', fetchImpl: server.fetch }, config);

	it('creates the session and opens its event stream', async () => {
		const created = await engine().request('wmp.session.create', { wmp: { version: '0.1' }, capabilities_offered: { flows: { max_concurrent: 4 } } });
		expect(created).toEqual({ wmp: { version: '0.1', session_id: 'ses-1' }, capabilities: { flows: {} } });
		expect(server.posts[0]).toMatchObject({ method: 'wmp.session.create', params: { capabilities_offered: { flows: { max_concurrent: 4 } } } });
		expect(new URL(server.streamUrls[0]).searchParams.get('session_id')).toBe('ses-1');
	});

	it('answers an ask through the host callback with wmp.flow.complete for the child flow', async () => {
		await engine().request('wmp.session.create', {});
		const params = { flow_id: 'vci-1', key_id: 'k1', htm: 'POST', htu: 'https://as.test/par', access_token: '', nonce: '' };
		server.push(ask('vci-1::dpop_proof::0', 'dpop_proof', params));
		await tick();
		expect(host.dpopProof).toHaveBeenCalledWith(params);
		expect(server.answers()).toEqual([expect.objectContaining({
			method: 'wmp.flow.complete',
			params: { wmp: { version: '0.1', session_id: 'ses-1' }, flow_id: 'vci-1::dpop_proof::0', result: { proof: 'dpop.jwt' } },
		})]);
	});

	it('answers the tx_code ask with the code, and the authorization ask once the URL is taken', async () => {
		await engine().request('wmp.session.create', {});
		server.push(ask('vci-1::tx_code::0', 'tx_code', { flow_id: 'vci-1' }));
		server.push(ask('vci-1::authorization::1', 'authorization', { flow_id: 'vci-1', url: 'https://as.test/authorize?x' }));
		await tick();
		expect(host.openAuthorization).toHaveBeenCalledWith({ flow_id: 'vci-1', url: 'https://as.test/authorize?x' });
		expect(server.answers().map((a) => [a.params.flow_id, a.params.result])).toEqual([
			['vci-1::tx_code::0', '123456'],
			['vci-1::authorization::1', {}],
		]);
	});

	it('refuses an ask the host fails, and one it has no callback for, with wmp.flow.error', async () => {
		await engine().request('wmp.session.create', {});
		server.push(ask('vci-1::attestation::0', 'attestation', { flow_id: 'vci-1', audience: 'https://as.test', challenge: 'c' }));
		server.push(ask('vci-1::response_encryption_key::1', 'response_encryption_key', { flow_id: 'vci-1' }));
		await tick();
		expect(server.answers().map((a) => [a.method, a.params.flow_id, a.params.code])).toEqual([
			['wmp.flow.error', 'vci-1::attestation::0', -31006],
			['wmp.flow.error', 'vci-1::response_encryption_key::1', -32601],
		]);
	});

	it("hands every other notification to onNotification, as the in-browser engine's", async () => {
		await engine().request('wmp.session.create', {});
		const progress = { jsonrpc: '2.0' as const, method: 'wmp.flow.progress', params: { flow_id: 'vci-1', step: 'offer_parsed', payload: { credential_issuer: 'https://i' } } };
		server.push(progress);
		server.push({ jsonrpc: '2.0', method: 'wmp.flow.cancel', params: { flow_id: 'vci-1::sign::3', reason: 'the ask timed out' } });
		await tick();
		expect(notifications.map((n) => JSON.parse(n))).toEqual([progress]);
	});

	it('forwards flow requests and passes on the engine error with its reason', async () => {
		server.onPost = (m) => {
			if (m.method === 'wmp.session.create') return { wmp: { version: '0.1', session_id: 'ses-1' } };
			throw new Error('unreachable');
		};
		const fetchImpl = server.fetch;
		server.fetch = async (input, init) => {
			const body = init?.body ? JSON.parse(String(init.body)) as Msg : null;
			if (body?.method === 'wmp.flow.start') {
				server.posts.push(body);
				return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -31006, message: 'Flow error', data: { reason: 'untrusted_issuer' } } }), { status: 200 });
			}
			return fetchImpl(input, init);
		};
		const e = createRemoteEngine({ rpcUrl: RPC, getToken: () => 'tok', fetchImpl: server.fetch }, config);
		await e.request('wmp.session.create', {});
		await expect(e.request('wmp.flow.start', { flow_id: 'vci-1', flow_type: 'oid4vci', params: {} }))
			.rejects.toMatchObject({ code: -31006, data: { reason: 'untrusted_issuer' } });
	});

	it('closes the session when freed', async () => {
		const e = engine();
		await e.request('wmp.session.create', {});
		e.free?.();
		await tick();
		expect(server.posts.at(-1)).toMatchObject({ method: 'wmp.session.close' });
	});

	describe('the session across page loads (the issuer login redirect)', () => {
		class MemoryStorage {
			m = new Map<string, string>();
			getItem(k: string) { return this.m.get(k) ?? null; }
			setItem(k: string, v: string) { this.m.set(k, v); }
			removeItem(k: string) { this.m.delete(k); }
		}
		let storage: MemoryStorage;
		const engineWith = () => createRemoteEngine({ rpcUrl: RPC, getToken: () => 'tok', fetchImpl: server.fetch, storage: storage as unknown as Storage }, config);
		beforeEach(() => { storage = new MemoryStorage(); });

		it('rejoins the same session after a page load, from the last event handled', async () => {
			await engineWith().request('wmp.session.create', {});
			server.push({ jsonrpc: '2.0', method: 'wmp.flow.progress', params: { flow_id: 'vci-1', step: 'authorization_required', payload: {} } });
			await tick();

			// The page came back from the issuer: a new engine object, the same tab.
			const created = await engineWith().request('wmp.session.create', {});
			expect(created).toMatchObject({ wmp: { session_id: 'ses-1' } });
			expect(server.posts.filter((p) => p.method === 'wmp.session.create')).toHaveLength(1);
			expect(new URL(server.streamUrls.at(-1)!).searchParams.get('session_id')).toBe('ses-1');
			expect(server.streamHeaders.at(-1)!['Last-Event-ID']).toBe('1');
		});

		it('opens a new session when the engine no longer has the saved one', async () => {
			await engineWith().request('wmp.session.create', {});
			server.onPost = (m) => m.method === 'wmp.session.create'
				? { wmp: { version: '0.1', session_id: 'ses-2' }, capabilities: {} }
				: {};
			server.nextStreamStatus = 404;
			const created = await engineWith().request('wmp.session.create', {});
			expect(created).toMatchObject({ wmp: { session_id: 'ses-2' } });
			expect(JSON.parse(storage.getItem(REMOTE_ENGINE_SESSION_KEY)!).sessionId).toBe('ses-2');
		});

		it('hands the URL to the page before answering, and answers before the page is done with it', async () => {
			// A presentation keeps the verifier's redirect for the completion, which
			// may follow the answer at once; an issuance leaves for the login after.
			let answersAtCall = -1;
			let finish!: () => void;
			host.openAuthorization = vi.fn(() => {
				answersAtCall = server.answers().length;
				return new Promise<void>((resolve) => { finish = resolve; });
			});
			await engineWith().request('wmp.session.create', {});
			server.push(ask('vp-1::authorization::0', 'authorization', { flow_id: 'vp-1', url: 'https://verifier.test/done' }));
			await tick();
			expect(answersAtCall).toBe(0);
			expect(server.answers()).toEqual([expect.objectContaining({ method: 'wmp.flow.complete', params: expect.objectContaining({ flow_id: 'vp-1::authorization::0', result: {} }) })]);
			finish();
		});

		it('forgets the session when it is closed', async () => {
			const e = engineWith();
			await e.request('wmp.session.create', {});
			expect(storage.getItem(REMOTE_ENGINE_SESSION_KEY)).not.toBeNull();
			await e.request('wmp.session.close', {});
			expect(storage.getItem(REMOTE_ENGINE_SESSION_KEY)).toBeNull();
		});
	});
});
