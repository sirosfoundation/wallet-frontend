import type { JsonValue, PresentationRequest } from '@sirosfoundation/siros-wallet-core';
import { OIDFlowError } from '../../errors';
import { requireWebOrigin } from '@/lib/wallet-core/origin';

type DcApiRequest = Exclude<PresentationRequest, string>;

// The companion transports JSON members separately in the popup URL. Keep their
// original text, including transaction bytes and any duplicate members Rust must reject.
function requestData(params: URLSearchParams): Pick<DcApiRequest, 'protocol' | 'data'> {
	const signed = params.has('request');
	const members: string[] = [];
	const seen = new Set<string>();
	params.forEach((value, key) => {
		if (seen.has(key)) throw new Error('Duplicate companion parameter');
		seen.add(key);
		if (key === 'request_id' || key === 'client_id') return;
		let encoded = JSON.stringify(value);
		if (signed) {
			if (key !== 'request' || !value) throw new Error('Invalid signed companion envelope');
		} else if (key === 'response_uri') {
			// The opener's page URL is a callback detail. Delivery uses postMessage.
			return;
		} else if (['client_metadata', 'dcql_query', 'transaction_data'].includes(key)) {
			JSON.parse(value); // Require exactly one complete JSON value before embedding it.
			encoded = value;
		} else if (!['response_type', 'response_mode', 'nonce', 'state'].includes(key)) {
			throw new Error('Unsupported companion parameter');
		}
		members.push(JSON.stringify(key) + ':' + encoded);
	});
	return {
		protocol: signed ? 'openid4vp-v1-signed' : 'openid4vp-v1-unsigned',
		data: '{' + members.join(',') + '}',
	};
}

async function handshake(opener: Window, requestId: string, signal: AbortSignal): Promise<string> {
	signal.throwIfAborted();
	const listeners = new AbortController();
	let timeout: number | undefined;
	try {
		return await new Promise<string>((resolve, reject) => {
			timeout = window.setTimeout(() => reject(new Error('Origin handshake timeout')), 5000);
			signal.addEventListener('abort', () => reject(signal.reason), { signal: listeners.signal });
			window.addEventListener('message', event => {
				if (event.source !== opener || event.data?.type !== 'WC_ORIGIN_ACK') return;
				if (event.data.requestId !== requestId || !event.origin || event.origin === 'null') {
					reject(new Error('Invalid companion acknowledgement'));
				} else {
					resolve(event.origin);
				}
			}, { signal: listeners.signal });
			// Only the correlation ID is public until the browser identifies the opener.
			opener.postMessage({ type: 'WC_ORIGIN_CHECK', requestId }, '*');
		});
	} finally {
		listeners.abort();
		window.clearTimeout(timeout);
	}
}

/** A single request and its reply, bound to the same opener or native request. */
export class DCAPISession {
	readonly #params: URLSearchParams;
	#started = false;
	#reply?: (payload: Record<string, JsonValue>) => void;
	#close?: () => void;

	constructor(url: URL) {
		this.#params = new URLSearchParams(url.search);
	}

	async initialize(signal: AbortSignal): Promise<DcApiRequest> {
		if (this.#started) throw new Error('DC API session already started');
		this.#started = true;
		signal.throwIfAborted();
		const opener: Window | null = window.opener;
		const ids = this.#params.getAll('request_id');
		const requestId = ids[0];
		if (ids.length !== 1 || !requestId) throw new Error('Invalid DC API request ID');
		if (!opener) return this.#nativeRequest(requestId, signal);
		if (opener.closed) throw new Error('Missing companion window');
		this.#close = () => {
			if (!signal.aborted && window.opener === opener) window.close();
		};
		const request = requestData(this.#params);
		const verifiedOrigin = await handshake(opener, requestId, signal);
		signal.throwIfAborted();
		if (!this.#close) throw new Error('DC API session closed');
		requireWebOrigin(verifiedOrigin);
		const reportedOrigin = this.#params.get('client_id');
		if (reportedOrigin !== null && reportedOrigin !== verifiedOrigin) throw new Error('Companion origin mismatch');

		function checkOpener() {
			if (window.opener !== opener || opener?.closed) throw new Error('Companion window changed');
		}
		checkOpener();
		this.#reply = payload => {
			signal.throwIfAborted();
			checkOpener();
			const result = typeof payload.error === 'string' ? payload : { response: payload };
			opener.postMessage({ ...result, type: 'WC_WALLET_RESPONSE', requestId }, verifiedOrigin);
		};
		return { ...request, verifiedOrigin };
	}

	#nativeRequest(requestId: string, signal: AbortSignal): DcApiRequest {
		// Deep links can reach this same WebView. Only the bridge can associate a
		// request ID with the OS caller, original request and pending reply.
		const bridge = window.nativeWrapper;
		if (window.top !== window || !bridge) throw new Error('Native DC API unavailable');
		if (typeof bridge.getDcApiRequest !== 'function' || typeof bridge.sendDcApiResponseForRequest !== 'function') {
			if (typeof bridge.sendDcApiResponse === 'function') {
				throw new OIDFlowError({ code: 'NATIVE_UPDATE_REQUIRED', message: 'Android wallet update required' });
			}
			throw new Error('Native DC API unavailable');
		}
		const request = bridge.getDcApiRequest(requestId);
		if (!request) throw new Error('No pending native DC API request');

		const active = () => !window.opener && window.nativeWrapper === bridge;
		this.#close = () => {
			if (active()) bridge.sendDcApiResponseForRequest(requestId, '', 'cancelled');
		};
		signal.addEventListener('abort', () => this.close(), { once: true });
		const { protocol, data, verifiedOrigin } = JSON.parse(request);
		if (typeof protocol !== 'string' || !protocol || typeof data !== 'string' || !data ||
			typeof verifiedOrigin !== 'string') throw new Error('Invalid native DC API request');
		if (!/^android:apk-key-hash:[A-Za-z0-9+/_-]{43}$/.test(verifiedOrigin)) requireWebOrigin(verifiedOrigin);
		this.#reply = payload => {
			signal.throwIfAborted();
			// A native reply consumes this ID, even when the OS reports it as expired.
			this.#close = undefined;
			if (!active()) throw new Error('Native DC API session changed');
			const response = JSON.stringify({ protocol, data: payload });
			if (!bridge.sendDcApiResponseForRequest(requestId, response, undefined)) {
				throw new Error('Native DC API request expired');
			}
		};
		// The old Android picker supplies batch IDs, without query or copy IDs.
		// Omit selection so the user chooses the credentials inside the wallet.
		return { protocol, data, verifiedOrigin };
	}

	respond(payload: JsonValue): void {
		const reply = this.#reply;
		if (!reply) throw new Error('No verified DC API session');
		if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('Missing wallet response');
		this.#reply = undefined;
		reply(payload);
	}

	close(): void {
		const close = this.#close;
		this.#reply = undefined;
		this.#close = undefined;
		close?.();
	}
}
