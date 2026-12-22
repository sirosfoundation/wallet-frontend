import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseOIDFlowCallbackUrl } from '../../utils/oidFlowCallbackUrl';
import { DCAPISession } from './DCAPISession';

const requestId = 'wallet-request';
const origin = 'https://verifier.example';
const opener = { postMessage: vi.fn() };
const jwt = 'e30.eyJ4IjoxfQ.sig';
const signed = { request: jwt };
const unsigned = {
	response_uri: origin + '/shop',
	response_mode: 'dc_api',
	response_type: 'vp_token',
	nonce: 'n+"once',
	state: 'a&b',
	client_metadata: '{ "client_name": "Example" }',
	dcql_query: '{"credentials":[], "credentials":[{}]}',
	transaction_data: '[ "eyAgfQ" ]',
};

function session(fields: Record<string, string> = signed, extra?: [string, string]) {
	const url = new URL('https://wallet.example/popup');
	url.search = new URLSearchParams({ request_id: requestId, client_id: origin, ...fields }).toString();
	if (extra) url.searchParams.append(...extra);
	return new DCAPISession(url);
}

function ack(from = origin, id = requestId, source: Window | null = opener as unknown as Window) {
	window.dispatchEvent(new MessageEvent('message', {
		source, origin: from, data: { type: 'WC_ORIGIN_ACK', requestId: id },
	}));
}

describe('Wallet companion', () => {
	let controller: AbortController;
	beforeEach(() => {
		controller = new AbortController();
		vi.stubGlobal('opener', opener);
		vi.stubGlobal('close', vi.fn());
		opener.postMessage.mockClear();
	});

	afterEach(() => {
		controller.abort();
		vi.unstubAllGlobals();
		vi.useRealTimers();
	});

	it('preserves the compact JAR and binds a single encrypted reply to the verified opener', async () => {
		const popup = session();
		const result = popup.initialize(controller.signal);
		expect(opener.postMessage).toHaveBeenCalledWith({ type: 'WC_ORIGIN_CHECK', requestId }, '*');
		expect(() => popup.respond({ response: 'jwe' })).toThrow();
		ack('https://other.example', requestId, null);
		ack();
		expect(await result).toEqual({ protocol: 'openid4vp-v1-signed', data: JSON.stringify(signed), verifiedOrigin: origin });
		const response = { response: 'jwe' };
		popup.respond(response);
		expect(opener.postMessage).toHaveBeenLastCalledWith({ type: 'WC_WALLET_RESPONSE', requestId, response }, origin);
		expect(window.close).not.toHaveBeenCalled();
		popup.close();
		expect(window.close).toHaveBeenCalledOnce();
		expect(() => popup.respond(response)).toThrow();
		await expect(popup.initialize(controller.signal)).rejects.toThrow();
	});

	it('preserves original JSON members and omits the transport fields from an unsigned request', async () => {
		const popup = session(unsigned);
		const result = popup.initialize(controller.signal);
		ack();
		const { data, protocol } = await result;
		expect(protocol).toBe('openid4vp-v1-unsigned');
		expect(JSON.parse(data)).toEqual({
			response_mode: 'dc_api', response_type: 'vp_token', nonce: unsigned.nonce, state: unsigned.state,
			client_metadata: { client_name: 'Example' }, dcql_query: { credentials: [{}] }, transaction_data: ['eyAgfQ'],
		});
		for (const text of [unsigned.dcql_query, unsigned.client_metadata, unsigned.transaction_data]) expect(data).toContain(text);
		const response = { vp_token: { pid: ['presentation'] }, state: unsigned.state };
		popup.respond(response);
		expect(opener.postMessage).toHaveBeenLastCalledWith({ type: 'WC_WALLET_RESPONSE', requestId, response }, origin);
	});

	it('propagates a released error as a companion rejection', async () => {
		const popup = session();
		const result = popup.initialize(controller.signal);
		ack();
		await result;
		popup.respond({ error: 'access_denied', state: 'original' });
		expect(opener.postMessage).toHaveBeenLastCalledWith({ type: 'WC_WALLET_RESPONSE', requestId, error: 'access_denied', state: 'original' }, origin);
	});

	it('dismisses the popup once without releasing a held error', async () => {
		const popup = session();
		const result = popup.initialize(controller.signal);
		ack();
		await result;
		popup.close();
		popup.close();
		expect(window.close).toHaveBeenCalledOnce();
		expect(opener.postMessage).toHaveBeenCalledOnce();
		expect(() => popup.respond({ error: 'access_denied' })).toThrow();
	});

	it.each([
		['duplicate ID', session(signed, ['request_id', requestId])],
		['ambiguous signed request', session({ ...signed, ...unsigned })],
		['legacy preselection', session({ ...unsigned, selected_credential_id: 'credential' })],
		['spoofed origin', session({ ...unsigned, request_origin: origin })],
		['injected parameter', session({ ...unsigned, client_metadata: '{}, "nonce":"other"' })],
	])('rejects %s before the handshake', async (_, popup) => {
		await expect(popup.initialize(controller.signal)).rejects.toThrow();
		expect(opener.postMessage).not.toHaveBeenCalled();
	});

	it('refuses an insecure opener even when the supplied client ID agrees', async () => {
		const insecure = 'http://verifier.example';
		const popup = session({ ...signed, client_id: insecure });
		const result = popup.initialize(controller.signal);
		ack(insecure);
		await expect(result).rejects.toThrow('Invalid website origin');
		expect(() => popup.respond({ response: 'jwe' })).toThrow();
	});

	it.each([
		['origin mismatch', 'https://other.example', requestId],
		['opaque origin', 'null', requestId],
		['request mismatch', origin, 'another-request'],
	])('refuses the acknowledgement on %s', async (_, sender, id) => {
		const popup = session();
		const result = popup.initialize(controller.signal);
		ack(sender, id);
		await expect(result).rejects.toThrow();
		expect(() => popup.respond({ response: 'jwe' })).toThrow();
	});

	it.each(['abort', 'timeout'])('discards late acknowledgements after %s', async reason => {
		vi.useFakeTimers();
		const popup = session();
		const result = popup.initialize(controller.signal);
		if (reason === 'abort') controller.abort();
		else vi.advanceTimersByTime(5000);
		await expect(result).rejects.toThrow();
		ack();
		expect(vi.getTimerCount()).toBe(0);
		expect(() => popup.respond({ response: 'jwe' })).toThrow();
	});

	it.each(['abort', 'opener changed'])('refuses a previously verified reply after %s', async reason => {
		const popup = session();
		const result = popup.initialize(controller.signal);
		ack();
		await result;
		if (reason === 'abort') controller.abort();
		else vi.stubGlobal('opener', { postMessage: vi.fn() });
		expect(() => popup.respond({ response: 'jwe' })).toThrow();
		expect(opener.postMessage).toHaveBeenCalledOnce();
	});
});

describe('Android wallet', () => {
	const protocol = 'openid4vp-v1-signed';
	const request = { protocol, data: JSON.stringify(signed), verifiedOrigin: origin };
	const bridge = {
		getDcApiRequest: vi.fn(),
		sendDcApiResponseForRequest: vi.fn(),
		sendDcApiResponse: vi.fn(),
	};
	let controller: AbortController;
	beforeEach(() => {
		controller = new AbortController();
		vi.stubGlobal('opener', null);
		vi.stubGlobal('nativeWrapper', bridge);
		vi.stubGlobal('close', vi.fn());
		bridge.getDcApiRequest.mockReturnValue(JSON.stringify(request));
		bridge.sendDcApiResponseForRequest.mockReturnValue(true);
	});

	afterEach(() => {
		controller.abort();
		vi.unstubAllGlobals();
		vi.clearAllMocks();
	});

	it('takes the request from Android and lets the wallet choose exact copies for multiple legacy batches', async () => {
		const url = new URL('https://wallet.example/cb');
		url.search = new URLSearchParams({
			request_id: requestId, request_origin: 'https://spoof.example', request_protocol: protocol,
			clientId: 'null', request: 'different', selected_credential_id: '13',
		}).toString();
		url.searchParams.append('selected_credential_id', '18');
		expect(parseOIDFlowCallbackUrl(url).type).toBe('dc_api_request');
		const native = new DCAPISession(url);
		expect(await native.initialize(controller.signal)).toEqual(request);
		expect(bridge.getDcApiRequest).toHaveBeenCalledWith(requestId);
		const data = { response: 'encrypted' };
		native.respond(data);
		native.close();
		expect(bridge.sendDcApiResponseForRequest).toHaveBeenCalledExactlyOnceWith(
			requestId, JSON.stringify({ protocol, data }), undefined,
		);
		expect(bridge.sendDcApiResponse).not.toHaveBeenCalled();
		expect(window.close).not.toHaveBeenCalled();
		expect(() => native.respond(data)).toThrow();
	});

	it('preserves Android app origins, raw unsigned requests and the full released payload', async () => {
		const protocol = 'openid4vp-v1-unsigned';
		const verifiedOrigin = 'android:apk-key-hash:' + 'A'.repeat(43);
		const data = '{ "dcql_query": ' + unsigned.dcql_query + ' }';
		bridge.getDcApiRequest.mockReturnValue(JSON.stringify({ protocol, verifiedOrigin, data }));
		const native = session({ request_protocol: protocol });
		expect(await native.initialize(controller.signal)).toEqual({ protocol, verifiedOrigin, data });
		const response = { vp_token: { credential: ['jwt'] }, state: 'original' };
		native.respond(response);
		expect(bridge.sendDcApiResponseForRequest).toHaveBeenCalledWith(
			requestId, JSON.stringify({ protocol, data: response }), undefined,
		);
	});

	it.each(['dismiss', 'abort'])('cancels on %s without releasing the withheld error or a fabricated response', async action => {
		const native = session();
		await native.initialize(controller.signal);
		if (action === 'abort') controller.abort();
		else native.close();
		native.close();
		expect(bridge.sendDcApiResponseForRequest).toHaveBeenCalledExactlyOnceWith(requestId, '', 'cancelled');
		expect(() => native.respond({ error: 'access_denied' })).toThrow();
	});

	it('prompts for an app update when the legacy wrapper can only send a reply', async () => {
		vi.stubGlobal('nativeWrapper', { sendDcApiResponse: bridge.sendDcApiResponse });
		const url = new URL('https://wallet.example/cb?request_id=id&request_protocol=openid4vp-v1-unsigned');
		expect(parseOIDFlowCallbackUrl(url).type).toBe('dc_api_request');
		await expect(new DCAPISession(url).initialize(controller.signal)).rejects.toMatchObject({ code: 'NATIVE_UPDATE_REQUIRED' });
		expect(bridge.sendDcApiResponse).not.toHaveBeenCalled();
	});

	it.each(['missing', 'browser', 'opener', 'duplicate ID'])('refuses URL-only provenance with %s', async mode => {
		if (mode === 'missing') bridge.getDcApiRequest.mockReturnValue(null);
		if (mode === 'browser') vi.stubGlobal('nativeWrapper', undefined);
		if (mode === 'opener') vi.stubGlobal('opener', opener);
		const native = session({ ...signed, request_protocol: protocol, request_origin: origin },
			mode === 'duplicate ID' ? ['request_id', 'second'] : undefined);
		await expect(native.initialize(controller.signal)).rejects.toThrow();
		expect(() => native.respond({ response: 'encrypted' })).toThrow();
		expect(bridge.sendDcApiResponseForRequest).not.toHaveBeenCalled();
		expect(bridge.sendDcApiResponse).not.toHaveBeenCalled();
	});

	it.each(['null', 'http://verifier.example', origin + '/path', 'android:apk-key-hash:invalid'])(
		'rejects invalid platform origin %s', async verifiedOrigin => {
			bridge.getDcApiRequest.mockReturnValue(JSON.stringify({ ...request, verifiedOrigin }));
			await expect(session().initialize(controller.signal)).rejects.toThrow();
		},
	);

	it.each(['opener', 'bridge'])('drops the reply if the context changes through %s', async mode => {
		const native = session();
		await native.initialize(controller.signal);
		if (mode === 'opener') vi.stubGlobal('opener', opener);
		if (mode === 'bridge') vi.stubGlobal('nativeWrapper', { ...bridge });
		expect(() => native.respond({ response: 'encrypted' })).toThrow();
		expect(bridge.sendDcApiResponseForRequest).not.toHaveBeenCalled();
	});

	it('reports a superseded request instead of retrying against a new caller', async () => {
		const native = session();
		await native.initialize(controller.signal);
		bridge.sendDcApiResponseForRequest.mockReturnValue(false);
		expect(() => native.respond({ response: 'encrypted' })).toThrow('expired');
		expect(() => native.respond({ response: 'encrypted' })).toThrow();
		native.close();
		expect(bridge.sendDcApiResponseForRequest).toHaveBeenCalledOnce();
		expect(bridge.sendDcApiResponse).not.toHaveBeenCalled();
	});
});
