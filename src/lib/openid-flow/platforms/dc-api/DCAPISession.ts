import type { JsonValue, PresentationRequest } from '@sirosfoundation/siros-wallet-core';
import { requireWebOrigin } from '@/lib/wallet-core/origin';

type CompanionRequest = Exclude<PresentationRequest, string>;

// The companion transports JSON members separately in the popup URL. Keep their
// original text, including transaction bytes and any duplicate members Rust must reject.
function requestData(params: URLSearchParams): Pick<CompanionRequest, 'protocol' | 'data'> {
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

/** A single request and its reply to the browser-verified companion window. */
export class DCAPISession {
	readonly #params: URLSearchParams;
	#started = false;
	#reply?: (payload: JsonValue) => void;

	constructor(url: URL) {
		this.#params = new URLSearchParams(url.search);
	}

	async initialize(signal: AbortSignal): Promise<CompanionRequest> {
		if (this.#started) throw new Error('Companion session already started');
		this.#started = true;
		const opener: Window | null = window.opener;
		const requestId = this.#params.get('request_id');
		if (!opener || opener.closed || !requestId) throw new Error('Missing companion window or request ID');
		const request = requestData(this.#params);
		const verifiedOrigin = await handshake(opener, requestId, signal);
		signal.throwIfAborted();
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
			if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('Missing wallet response');
			const result = typeof payload.error === 'string' ? payload : { response: payload };
			opener.postMessage({ ...result, type: 'WC_WALLET_RESPONSE', requestId }, verifiedOrigin);
			window.close();
		};
		return { ...request, verifiedOrigin };
	}

	respond(payload: JsonValue): void {
		const reply = this.#reply;
		if (!reply) throw new Error('No verified companion session');
		this.#reply = undefined;
		reply(payload);
	}
}
