import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
