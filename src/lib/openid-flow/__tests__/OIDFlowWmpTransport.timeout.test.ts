// @vitest-environment node
/**
 * OIDFlowWmpTransport: a step that times out ends the flow for good, here and
 * on the backend, so nothing is signed for it afterwards.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { OIDFlowWmpTransport } from '../transports/OIDFlowWmpTransport';

vi.mock('@/config', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/config')>()),
	ENGINE_STEP_TIMEOUT_MS: 100,
}));

const RPC = 'https://engine.test/api/v2/wallet/rpc';
type Msg = { jsonrpc: '2.0'; id?: string | number; method?: string; params?: any; result?: any; error?: any };

/** Returned by onPost to answer the call with a JSON-RPC error. */
class RpcError {
	constructor(public code: number, public message: string) {}
}

/** A fake WMP server: answers POSTs and pushes events on one SSE stream. */
class FakeEngine {
	private controller: ReadableStreamDefaultController<Uint8Array> | null = null;
	private nextEventId = 1;
	posts: Msg[] = [];
	onPost: (m: Msg) => Promise<unknown> | unknown = () => ({});

	push(msg: Msg): void {
		const frame = `id: ${this.nextEventId++}\nevent: wmp\ndata: ${JSON.stringify(msg)}\n\n`;
		this.controller?.enqueue(new TextEncoder().encode(frame));
	}

	fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		if (init?.method === 'GET' && String(input).split('?')[0] === `${RPC}/events`) {
			const stream = new ReadableStream<Uint8Array>({ start: (c) => { this.controller = c; } });
			return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
		}
		const msg = JSON.parse(String(init?.body)) as Msg;
		this.posts.push(msg);
		const result = await this.onPost(msg);
		if (msg.id === undefined || !msg.method) return new Response('', { status: 202 });
		if (result instanceof RpcError) {
			return new Response(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: result.code, message: result.message } }), { status: 200 });
		}
		return new Response(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }), { status: 200 });
	};
}

describe('OIDFlowWmpTransport (step timeout)', () => {
	let engine: FakeEngine;
	let transport: OIDFlowWmpTransport;
	let signed: unknown[];

	beforeEach(() => {
		engine = new FakeEngine();
		vi.stubGlobal('fetch', engine.fetch);
		transport = new OIDFlowWmpTransport(RPC, 'wss://engine.test/api/v2/wallet', 'token-123');
		signed = [];
		transport.onSignRequest(async (req) => { signed.push(req); return { vpToken: JSON.stringify({ pid: ['LATE'] }) }; });
	});

	afterEach(() => { vi.unstubAllGlobals(); });

	it('ends a presentation that times out after the consent, and refuses a late sign sub-flow for it', async () => {
		let flowId = '';
		let handle = '';
		engine.onPost = (m) => {
			if (m.method === 'wmp.session.create') return { wmp: { version: '0.1', session_id: 'ses-t' }, capabilities: { oid4vp: {} } };
			if (m.method === 'wmp.flow.start') {
				flowId = m.params.flow_id;
				setTimeout(() => engine.push({ jsonrpc: '2.0', method: 'wmp.flow.progress', params: { flow_id: flowId, step: 'awaiting_consent',
					payload: { dcql_query: { credentials: [{ id: 'pid', format: 'dc+sd-jwt' }] }, verifier_info: { name: 'V' } } } }), 0);
				return { flow_id: flowId, flow_type: 'oid4vp' };
			}
			if (m.method === 'wmp.flow.action') {
				handle = m.params.params.selections[0].selection_handle;
				return { status: 'accepted' }; // ...and the engine goes quiet
			}
			return {};
		};

		await transport.startOID4VPFlow({ requestUriRef: 'https://verifier.test/req/1', clientId: 'x509_san_dns:verifier.test' });
		const second = transport.startOID4VPFlow({ selectedCredentials: [{
			batchId: 1, credentialQueryId: 'pid', walletCredentialRef: '42', credentialRaw: 'SDJWT-RAW', holderKeyKid: 'kid-1', disclosedClaims: [],
		}] });
		await expect(second).rejects.toThrow('Request timeout');
		await vi.waitFor(() => expect(engine.posts).toContainEqual(expect.objectContaining({
			method: 'wmp.flow.cancel', params: expect.objectContaining({ flow_id: flowId, reason: 'timeout' }),
		})));

		// The engine wakes up and asks for the presentation anyway.
		engine.push({ jsonrpc: '2.0', id: 'srv-late', method: 'wmp.flow.start', params: {
			flow_type: 'sign', flow_id: `${flowId}-sign`,
			params: { action: 'sign_presentation', parent_flow_id: flowId, nonce: 'n', audience: 'a',
				credentials_to_include: [{ credential_query_id: 'pid' }], selection_handle: handle },
		} });
		await vi.waitFor(() => expect(engine.posts).toContainEqual(expect.objectContaining({
			method: 'wmp.flow.error', params: expect.objectContaining({ flow_id: `${flowId}-sign` }),
		})));
		expect(signed).toHaveLength(0);
		expect(JSON.stringify(engine.posts)).not.toContain('LATE');
	});

	it('ends an issuance that times out, here and on the backend', async () => {
		let flowId = '';
		engine.onPost = (m) => {
			if (m.method === 'wmp.session.create') return { wmp: { version: '0.1', session_id: 'ses-i' }, capabilities: { oid4vci: {} } };
			if (m.method === 'wmp.flow.start') { flowId = m.params.flow_id; return { flow_id: flowId, flow_type: 'oid4vci' }; }
			return {};
		};
		await expect(transport.startOID4VCIFlow({ credentialOfferUri: 'https://issuer.test/offer' })).rejects.toThrow('Request timeout');
		await vi.waitFor(() => expect(engine.posts).toContainEqual(expect.objectContaining({
			method: 'wmp.flow.cancel', params: expect.objectContaining({ flow_id: flowId, reason: 'timeout' }),
		})));
	});


	describe('a refused start or action RPC', () => {
		/** Waits past the step timeout: an abandoned waiter would time out (and cancel the flow) by then. */
		const pastTheStepTimeout = () => new Promise((r) => setTimeout(r, 250));
		const timedOut = () => engine.posts.some((p) => p.method === 'wmp.flow.cancel' && p.params?.reason === 'timeout');

		it('answers a refused issuance start through its waiter, which does not time out later', async () => {
			engine.onPost = (m) => {
				if (m.method === 'wmp.session.create') return { wmp: { version: '0.1', session_id: 'ses-r1' }, capabilities: { oid4vci: {} } };
				if (m.method === 'wmp.flow.start') return new RpcError(-32602, 'bad offer');
				return {};
			};
			const r = await transport.startOID4VCIFlow({ credentialOfferUri: 'https://issuer.test/offer' });
			expect(r).toMatchObject({ success: false, error: { message: 'bad offer' } });
			await pastTheStepTimeout();
			expect(timedOut()).toBe(false);
		});

		it('answers a refused presentation start through its waiter, which does not time out later', async () => {
			engine.onPost = (m) => {
				if (m.method === 'wmp.session.create') return { wmp: { version: '0.1', session_id: 'ses-r2' }, capabilities: { oid4vp: {} } };
				if (m.method === 'wmp.flow.start') return new RpcError(-32602, 'bad request uri');
				return {};
			};
			const r = await transport.startOID4VPFlow({ requestUriRef: 'https://verifier.test/req/1', clientId: 'x509_san_dns:verifier.test' });
			expect(r).toMatchObject({ success: false, error: { message: 'bad request uri' } });
			await pastTheStepTimeout();
			expect(timedOut()).toBe(false);
		});

		it('answers a refused presentation action through its waiter, which does not time out later', async () => {
			engine.onPost = (m) => {
				if (m.method === 'wmp.session.create') return { wmp: { version: '0.1', session_id: 'ses-r3' }, capabilities: { oid4vp: {} } };
				if (m.method === 'wmp.flow.start') {
					const flowId = m.params.flow_id;
					setTimeout(() => engine.push({ jsonrpc: '2.0', method: 'wmp.flow.progress', params: { flow_id: flowId, step: 'awaiting_consent',
						payload: { dcql_query: { credentials: [{ id: 'pid', format: 'dc+sd-jwt' }] }, verifier_info: { name: 'V' } } } }), 0);
					return { flow_id: flowId, flow_type: 'oid4vp' };
				}
				if (m.method === 'wmp.flow.action') return new RpcError(-31001, 'selection refused');
				return {};
			};
			await transport.startOID4VPFlow({ requestUriRef: 'https://verifier.test/req/1', clientId: 'x509_san_dns:verifier.test' });
			const r = await transport.startOID4VPFlow({ selectedCredentials: [{
				batchId: 1, credentialQueryId: 'pid', walletCredentialRef: '42', credentialRaw: 'SDJWT-RAW', holderKeyKid: 'kid-1', disclosedClaims: [],
			}] });
			expect(r).toMatchObject({ success: false, error: { message: 'selection refused' } });
			await pastTheStepTimeout();
			expect(timedOut()).toBe(false);
		});
	});


});
