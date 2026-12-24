import { afterEach, expect, it, vi } from 'vitest';
import { DCAPISession } from './DCAPISession';

const requestId = 'wallet-request';
const origin = 'https://verifier.example';
const url = new URL(`https://wallet.example/?request_id=${requestId}&client_id=${origin}&request=jar`);
const response = { response: 'encrypted' };

afterEach(() => vi.unstubAllGlobals());

it.each([
	[origin, response], [origin, { error: 'access_denied' }], ['https://other.example', response],
] as const)('binds Companion delivery to the verified opener at %s for %o', async (sender, data) => {
	const opener = { postMessage: vi.fn() };
	vi.stubGlobal('opener', opener);
	const popup = new DCAPISession(url);
	const result = popup.initialize(new AbortController().signal);
	expect(opener.postMessage).toHaveBeenCalledWith({ type: 'WC_ORIGIN_CHECK', requestId }, '*');
	window.dispatchEvent(new MessageEvent('message', {
		source: opener as unknown as Window, origin: sender, data: { type: 'WC_ORIGIN_ACK', requestId },
	}));
	if (sender !== origin) {
		await expect(result).rejects.toThrow();
	} else {
		expect(await result).toEqual({ protocol: 'openid4vp-v1-signed', data: '{"request":"jar"}', verifiedOrigin: origin });
		popup.respond(data);
		expect(opener.postMessage).toHaveBeenLastCalledWith({ type: 'WC_WALLET_RESPONSE', requestId, response: data }, origin);
	}
	expect(() => popup.respond(response)).toThrow();
});

it.each(['reply', 'abort'])('uses only the Android request and consumes its ID once on %s', async action => {
	const protocol = 'openid4vp-v1-unsigned';
	const request = { protocol, data: '{ "nonce": "native" }', verifiedOrigin: 'android:apk-key-hash:' + 'A'.repeat(43) };
	const completeDcApiRequest = vi.fn();
	const send = vi.fn().mockReturnValue(true);
	const getDcApiRequest = vi.fn(() => JSON.stringify(request));
	vi.stubGlobal('opener', null);
	vi.stubGlobal('nativeWrapper', { getDcApiRequest, sendDcApiResponseForRequest: send, completeDcApiRequest });
	const controller = new AbortController();
	const native = new DCAPISession(url);
	expect(await native.initialize(controller.signal)).toEqual(request);
	expect(getDcApiRequest).toHaveBeenCalledWith(requestId);

	if (action === 'reply') native.respond(response);
	expect(completeDcApiRequest).not.toHaveBeenCalled();
	controller.abort();
	native.close();
	expect(completeDcApiRequest.mock.calls).toEqual(action === 'reply' ? [[requestId]] : []);
	const payload = action === 'reply' ? JSON.stringify({ protocol, data: response }) : '';
	expect(send).toHaveBeenCalledExactlyOnceWith(requestId, payload, action === 'reply' ? undefined : 'cancelled');
	expect(() => native.respond(response)).toThrow();
});

it('requires an app update instead of returning credentials to an unbound Android caller', async () => {
	vi.stubGlobal('opener', null);
	vi.stubGlobal('nativeWrapper', { sendDcApiResponse: vi.fn() });
	await expect(new DCAPISession(url).initialize(new AbortController().signal))
		.rejects.toMatchObject({ code: 'NATIVE_UPDATE_REQUIRED' });
});

it('preserves only the native selection in picker order and never infers it from callback IDs', async () => {
	const request = { protocol: 'openid4vp-v1-unsigned', data: '{}', verifiedOrigin: origin };
	const selection = [{ queryIndex: 2, credentialId: '101' }, { queryIndex: 0, credentialId: '102' }];
	const callback = new URL(url);
	callback.searchParams.append('selected_credential_id', '999');
	vi.stubGlobal('opener', null);
	for (const expected of [request, { ...request, selection }]) {
		vi.stubGlobal('nativeWrapper', { getDcApiRequest: () => JSON.stringify(expected), sendDcApiResponseForRequest: vi.fn() });
		const session = new DCAPISession(callback);
		expect(await session.initialize(new AbortController().signal)).toStrictEqual(expected);
		session.close();
	}
});
