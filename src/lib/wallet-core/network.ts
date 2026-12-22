// Copyright 2026 SIROS Foundation. BSD 2-Clause License.
import type { EngineHttpRequest, JsonValue } from '@sirosfoundation/siros-wallet-core';
import type { WalletNetwork } from './load';
import { corsMemory } from './cors';
import { proxyRequest, proxyResponse, proxySupportsBody } from './proxy';
import type { SessionContextValue } from '@/context/SessionContext';
import {
	ALLOWED_TRANSPORTS, BACKEND_URL, DIRECT_TRANSPORT_ALLOWED, ENGINE_URL, MODE, OHTTP_RELAY,
	TRANSPORT_PREFERENCE, WEBSOCKET_TRANSPORT_ALLOWED,
} from '@/config';
import { DEFAULT_TENANT_ID, getTenantFromUrlPath } from '@/lib/tenant';
import { loadWalletCore } from './load';
import { createWmpPresentation, type RemotePresentation } from './wmp';

export type PresentationNetwork = WalletNetwork & {
	createRemote?(): Promise<RemotePresentation | undefined>;
};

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
function browserFetch(url: URL, init: RequestInit) {
	return fetch(url, {
		...init, mode: 'cors', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', redirect: 'error',
	});
}

async function boundedReply(response: Response, maxBytes: number) {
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
export function walletNetwork(session: Session, signal: AbortSignal): PresentationNetwork {
	const { authTokens, obliviousKeyConfig, keystore } = session;
	const tenant = getTenantFromUrlPath() ?? DEFAULT_TENANT_ID;
	const owner = keystore.getUserHandleB64u();
	const cors = corsMemory(authTokens, tenant, owner);

	function checkSession() {
		signal.throwIfAborted();
		if (!owner || !keystore.isOpen() || keystore.getUserHandleB64u() !== owner ||
			(getTenantFromUrlPath() ?? DEFAULT_TENANT_ID) !== tenant) throw new Error('Wallet session ended');
	}

	function deadline(timeout: number) {
		return AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
	}

	function requiresOblivious() {
		checkSession();
		const state = keystore.getCalculatedWalletState();
		if (!state) throw new Error('Wallet locked');
		return !!obliviousKeyConfig || state.settings['useOblivious'] === 'true';
	}

	async function send(url: URL, method: 'GET' | 'POST', headers: Headers, body: Uint8Array<ArrayBuffer>,
		maxBytes: number, stop: AbortSignal, relayAuth?: string) {
		stop.throwIfAborted();
		if (!requiresOblivious()) {
			const result = await browserFetch(url, { method, headers, body: body.length ? body : undefined, signal: stop });
			return boundedReply(result, maxBytes);
		}
		if (!obliviousKeyConfig) throw new Error('Oblivious transport unavailable');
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
				const outerReply = await browserFetch(relay, {
					method: 'POST', headers: outer, body: ciphertext, signal: stop,
				});
				const answer = await boundedReply(outerReply, maxBytes + 65536);
				if (answer.status !== 200) throw new Error('Oblivious relay failed');
				return answer.body.buffer;
			},
		});
		stop.throwIfAborted();
		if (!response || response.body.length > maxBytes) throw new Error('Invalid oblivious response');
		return { ...response, headers: new Headers(response.headers) };
	}

	async function backend(path: '/proxy' | '/v1/evaluate' | '/v1/resolve', payload: unknown, limit: number, stop: AbortSignal) {
		stop.throwIfAborted();
		checkSession();
		const url = endpoint(BACKEND_URL.replace(/\/$/, '') + path, true);
		const token = await authTokens.ensureBackendToken();
		checkSession();
		if (!token.raw || !token.sub || token.tenantId !== tenant || token.isExpired()) throw new Error('Wallet session unavailable');
		const bearer = 'Bearer ' + token.raw;
		const reply = await send(url, 'POST', new Headers({
			'Content-Type': 'application/json', 'X-Tenant-ID': tenant, Authorization: bearer,
		}), new TextEncoder().encode(JSON.stringify(payload)), limit, stop, bearer);
		checkSession();
		if (reply.status === 401) authTokens.registerBackendTokenRejection();
		return reply;
	}

	async function trust(action: 'evaluate' | 'resolve', payload: JsonValue): Promise<JsonValue> {
		const reply = await backend(`/v1/${action}`, payload, 1 << 20, deadline(30000));
		if (reply.status !== 200) throw new Error('Trust service request failed');
		return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(reply.body));
	}

	async function exchange(request: EngineHttpRequest, url: URL, method: 'GET' | 'POST', headers: Headers) {
		const stop = deadline(request.timeout_ms);
		const limit = request.max_response_bytes;
		const direct = () => send(url, method, headers, new Uint8Array(request.body), limit, stop);

		async function proxy() {
			if (requiresOblivious()) throw new Error('Oblivious transport unavailable');
			// Allow for JSON escaping and enforce the body limit again after decoding.
			const outer = await backend('/proxy', proxyRequest(request, headers), 6 * limit + 65536, stop);
			return proxyResponse(request, outer);
		}

		if (requiresOblivious() || !WEBSOCKET_TRANSPORT_ALLOWED) return direct();
		if (!DIRECT_TRANSPORT_ALLOWED) return proxy();
		if (url.origin === globalThis.location?.origin || !proxySupportsBody(request, headers)) return direct();

		// A browser can hide the reply after a POST has reached its destination.
		// Check reachability without the payload. Avoid HEAD on single-use GET
		// routes, where servers may dispatch it to the GET handler.
		const singleUse = request.purpose === 'RequestObject' || request.purpose === 'Offer';
		let probe: 'OPTIONS' | 'HEAD' | undefined;
		if (singleUse) probe = 'OPTIONS';
		else if (method === 'POST') probe = 'HEAD';
		const route = cors.endpoint(url, method, probe);
		if (route.skip) return proxy();

		let response: Response;
		try {
			response = await browserFetch(url, {
				method: probe ?? 'GET', headers: probe ? undefined : headers, signal: stop,
			});
		} catch (error) {
			stop.throwIfAborted();
			if (!(error instanceof TypeError)) throw error;
			// A browser network failure alone cannot establish that the proxy works.
			const reply = await proxy();
			if (reply.status >= 200 && reply.status < 300) route.remember();
			return reply;
		}
		if (!probe) return boundedReply(response, limit);
		await response.body?.cancel();
		return direct();
	}

	return {
		async createRemote() {
			// The existing websocket preference selects remote orchestration for QR and links.
			const preferred = TRANSPORT_PREFERENCE.find(name => ALLOWED_TRANSPORTS.includes(name));
			if (!WEBSOCKET_TRANSPORT_ALLOWED || preferred === 'direct' || requiresOblivious()) return;
			const channel = ENGINE_URL && await createWmpPresentation(ENGINE_URL, authTokens, signal, () => {
				if (requiresOblivious()) throw new Error('Wallet network changed');
			}, tenant);
			if (!channel && !DIRECT_TRANSPORT_ALLOWED) throw new Error('Wallet engine unavailable');
			return channel || undefined;
		},
		async fetch(request) {
			if (!ALLOWED_TRANSPORTS.length) throw new Error('Wallet network disabled');
			const url = endpoint(request.url, request.allow_plaintext);
			// Reject literals and local names. The browser does not expose DNS answers to this callback.
			const host = url.hostname.replace(/\.$/, '');
			if (!host.includes('.') || /^\d+(\.\d+){3}$/.test(host) ||
				/\.(localhost|local|internal|home\.arpa)$/.test(host)) throw new Error('Unsupported wallet host');
			const { method, headers, body } = request;
			if ((method !== 'GET' && method !== 'POST') || (method === 'GET' && body.length) || headers.length % 2) {
				throw new Error('Invalid wallet request');
			}
			const fields = new Headers();
			for (let i = 0; i < headers.length; i += 2) fields.append(headers[i], headers[i + 1]);

			const reply = await exchange(request, url, method, fields);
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
