// Copyright 2026 SIROS Foundation. BSD 2-Clause License.
import type { JsonValue, WasmEngineConfig } from '@sirosfoundation/siros-wallet-core';
import type { SessionContextValue } from '@/context/SessionContext';
import { BACKEND_URL, DIRECT_TRANSPORT_ALLOWED, MODE, OHTTP_RELAY } from '@/config';
import { DEFAULT_TENANT_ID, getTenantFromUrlPath } from '@/lib/tenant';
import { loadWalletCore } from './load';

type Session = {
	authTokens: Pick<SessionContextValue['authTokens'], 'ensureBackendToken' | 'registerBackendTokenRejection'>;
	keystore: Pick<SessionContextValue['keystore'], 'getCalculatedWalletState' | 'isOpen' | 'getUserHandleB64u'>;
	obliviousKeyConfig: SessionContextValue['obliviousKeyConfig'];
};

function endpoint(raw: string, allowHttp = false) {
	const url = new URL(raw);
	if (url.username || url.password || (url.protocol !== 'https:' &&
		!(MODE === 'development' && allowHttp && url.protocol === 'http:'))) {
		throw new Error('Unsupported wallet endpoint');
	}
	return url;
}

// Fetch has no per-request redirect hop limit. Never allow a browser to forward a POST.
async function boundedFetch(url: URL, init: RequestInit, maxBytes: number) {
	const response = await fetch(url, {
		...init, credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', redirect: 'error',
	});
	let size = 0;
	const limited = response.body?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
		transform(chunk, controller) {
			size += chunk.byteLength;
			if (size > maxBytes) throw new Error('Wallet response exceeds the declared limit');
			controller.enqueue(chunk);
		},
	}));
	const body = limited ? new Uint8Array(await new Response(limited).arrayBuffer()) : new Uint8Array();
	return { status: response.status, headers: response.headers, body };
}

/** One operation, bound to the unlocked account and its cancellation signal. */
export function walletNetwork(session: Session, signal: AbortSignal): Pick<WasmEngineConfig, 'fetch' | 'pdp'> {
	const { authTokens, obliviousKeyConfig, keystore } = session;
	const tenant = getTenantFromUrlPath() ?? DEFAULT_TENANT_ID;
	const owner = keystore.getUserHandleB64u();

	function checkSession() {
		signal.throwIfAborted();
		if (!owner || !keystore.isOpen() || keystore.getUserHandleB64u() !== owner) throw new Error('Wallet session ended');
	}

	async function send(url: URL, method: 'GET' | 'POST', headers: Headers, body: Uint8Array<ArrayBuffer>,
		maxBytes: number, timeout: number, relayAuth?: string) {
		const stop = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
		checkSession();
		const state = keystore.getCalculatedWalletState();
		if (!state) throw new Error('Wallet locked');
		if (!obliviousKeyConfig) {
			if (state.settings['useOblivious'] === 'true') throw new Error('Oblivious transport unavailable');
			return boundedFetch(url, { method, headers, body: body.length ? body : undefined, signal: stop }, maxBytes);
		}
		const { encryptedHttpRequest } = await import('../utils/ohttpHelpers');
		const relay = endpoint(OHTTP_RELAY, true);
		const fields: Record<string, string> = {};
		headers.forEach((value, name) => { fields[name] = value; });
		const response = await encryptedHttpRequest(relay.href, obliviousKeyConfig, {
			url: url.href, method, headers: fields,
		}, {
			rawBody: body,
			async submit(ciphertext) {
				checkSession();
				const outer = new Headers({ 'Content-Type': 'message/ohttp-req' });
				// A verifier or issuer's Authorization header must stay inside the envelope.
				if (relayAuth && relay.origin === url.origin) outer.set('Authorization', relayAuth);
				// Reserve space for the encrypted bHTTP headers, framing and padding.
				const answer = await boundedFetch(relay, {
					method: 'POST', headers: outer, body: ciphertext, signal: stop,
				}, maxBytes + 65536);
				if (answer.status !== 200) throw new Error('Oblivious relay failed');
				return answer.body.buffer;
			},
		});
		stop.throwIfAborted();
		if (!response || response.body.length > maxBytes) throw new Error('Invalid oblivious response');
		return { ...response, headers: new Headers(response.headers) };
	}

	async function trust(action: 'evaluate' | 'resolve', payload: JsonValue): Promise<JsonValue> {
		checkSession();
		const url = endpoint(BACKEND_URL.replace(/\/$/, '') + '/v1/' + action, true);
		const token = await authTokens.ensureBackendToken();
		if (!token.raw || token.tenantId !== tenant || token.isExpired()) throw new Error('Trust session unavailable');
		const bearer = 'Bearer ' + token.raw;
		const reply = await send(url, 'POST', new Headers({
			'Content-Type': 'application/json', 'X-Tenant-ID': tenant, Authorization: bearer,
		}), new TextEncoder().encode(JSON.stringify(payload)), 1 << 20, 30000, bearer);
		checkSession();
		if (reply.status === 401) authTokens.registerBackendTokenRejection();
		if (reply.status !== 200) throw new Error('Trust service request failed');
		return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(reply.body));
	}

	return {
		async fetch(request) {
			if (!DIRECT_TRANSPORT_ALLOWED) throw new Error('Direct wallet transport is disabled');
			const url = endpoint(request.url, request.allow_plaintext);
			// Reject literals and local names. The browser does not expose DNS answers to this callback.
			const host = url.hostname.replace(/\.$/, '');
			if (!host.includes('.') || /^\d+(\.\d+){3}$/.test(host) ||
				/\.(localhost|local|internal|home\.arpa)$/.test(host)) throw new Error('Unsupported wallet host');
			const { method, headers, body, max_response_bytes, timeout_ms } = request;
			if ((method !== 'GET' && method !== 'POST') || (method === 'GET' && body.length) || headers.length % 2) {
				throw new Error('Invalid wallet request');
			}
			const fields = new Headers();
			for (let i = 0; i < headers.length; i += 2) fields.append(headers[i], headers[i + 1]);
			const reply = await send(url, method, fields, new Uint8Array(body), max_response_bytes, timeout_ms);
			checkSession();
			const pairs: string[] = [];
			reply.headers.forEach((value, name) => pairs.push(name, value));
			return { status: reply.status, headers: pairs, body: Array.from(reply.body) };
		},
		pdp: {
			async evaluate(request) {
				const core = await loadWalletCore();
				return core.authzenDecision(await trust('evaluate', core.authzenEvaluation(request)));
			},
			async resolve(request) {
				const core = await loadWalletCore();
				return core.authzenResolved(await trust('resolve', core.authzenResolution(request)));
			},
		},
	};
}
