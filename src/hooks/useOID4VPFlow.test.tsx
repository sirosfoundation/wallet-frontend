// @vitest-environment jsdom
import { StrictMode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { ReviewScreen } from '@sirosfoundation/siros-wallet-core';
import type { PresentationHandlers } from '@/lib/wallet-core/WalletCore';
import { OIDFlowError } from '@/lib/openid-flow/errors';
import type { OIDFlowCallbackURL } from '@/lib/openid-flow/types/OIDFlowTypes';
import useOID4VPFlow from './useOID4VPFlow';

const wallet = vi.hoisted(() => ({
	core: { present: vi.fn() }, ready: true, networkAllowed: true,
	release: vi.fn(), finish: vi.fn(),
}));
const companion = vi.hoisted(() => ({ initialize: vi.fn(), respond: vi.fn(), close: vi.fn() }));

vi.mock('@/config', () => ({ get ALLOWED_TRANSPORTS() { return wallet.networkAllowed ? ['websocket'] : []; } }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('./useStatusContext', () => ({ useStatusContext: () => ({ blockUpdates: () => wallet.release }) }));
vi.mock('./useWalletCore', () => ({ useWalletCore: () => wallet.ready ? wallet.core : null }));
vi.mock('@/lib/openid-flow/platforms/dc-api', () => ({
	DCAPISession: class {
		initialize = companion.initialize;
		respond = companion.respond;
		close = companion.close;
	},
}));

const request = {
	protocol: 'oid4vp', type: 'presentation_request',
	url: new URL('openid4vp://?client_id=client&request_uri=https%3A%2F%2Fexample.org%2Frequest%3Fv%3D%252F'),
} as const;
const dc = { ...request, type: 'dc_api_request' } as const;
const screen: ReviewScreen = {
	verifier: { type: 'origin', id: 'example.org', name: { text: 'Example', spans: [] } },
	ui_labels: {}, plans: [],
};

function start(callback: OIDFlowCallbackURL = request) {
	const hook = renderHook(() => useOID4VPFlow({ ...callback }, wallet.finish), { wrapper: StrictMode });
	type View = typeof hook.result.current;
	const show = <S extends View['status'],>(status: S) => waitFor(() => {
		const view = hook.result.current;
		expect(view.status).toBe(status);
		return view as Extract<View, { status: S }>;
	});
	return { ...hook, show };
}

beforeEach(() => {
	vi.resetAllMocks();
	window.history.replaceState({}, '', '/cb?request=private');
	wallet.core = { present: vi.fn() };
	wallet.ready = true;
	wallet.networkAllowed = true;
});

it('explains a disabled wallet network before a QR request reaches the wallet', async () => {
	wallet.networkAllowed = false;
	const flow = start();
	const { state } = await flow.show('error');
	expect(state.description).toBe('openIdCallback.vpFlowError.transportDisabled');
	expect(wallet.core.present).not.toHaveBeenCalled();
	expect(wallet.release).toHaveBeenCalledOnce();
	state.onClose();
	expect(wallet.finish).toHaveBeenCalledOnce();
});

it('waits for the wallet, reviews the original request once and shows confirmation until closed', async () => {
	wallet.ready = false;
	const chosen = vi.fn();
	wallet.core.present.mockImplementationOnce(async (_, host: PresentationHandlers) => {
		chosen(await host.review(screen));
		return { status: 'presented', delivery: { channel: 'posted' } };
	});
	const flow = start();
	expect(wallet.core.present).not.toHaveBeenCalled();
	wallet.ready = true;
	flow.rerender();
	const prompt = await flow.show('request');
	expect(prompt.request).toBe(screen);
	expect(window.location.search).toBe('');
	const choice = { plan: 1, slots: [[2], [1, 0]] };
	act(() => {
		prompt.onAccept(choice);
		prompt.onDecline();
	});
	const shared = await flow.show('shared');
	expect(shared.result.verifierName).toBe('Example');
	expect(wallet.core.present).toHaveBeenCalledExactlyOnceWith(request.url.href, expect.anything());
	expect(chosen).toHaveBeenCalledExactlyOnceWith(choice);
	expect(wallet.release).toHaveBeenCalledOnce();
	expect(wallet.finish).not.toHaveBeenCalled();
	shared.onClose?.();
	expect(wallet.finish).toHaveBeenCalledOnce();
});

it('aborts the pending question when the account changes and never replays it', async () => {
	const alice = wallet.core;
	alice.present.mockImplementationOnce((_, host: PresentationHandlers) => host.review(screen));
	const flow = start();
	const prompt = await flow.show('request');
	wallet.core = { present: vi.fn() };
	flow.rerender();
	expect(flow.result.current.status).toBe('loading');
	prompt.onDecline();
	await waitFor(() => expect(wallet.release).toHaveBeenCalledOnce());
	expect(alice.present.mock.calls[0][1].signal.aborted).toBe(true);
	expect(wallet.core.present).not.toHaveBeenCalled();
	expect(wallet.finish).toHaveBeenCalledOnce();
});

it('passes an explicit decline back to the wallet and closes without a success screen', async () => {
	const chosen = vi.fn();
	wallet.core.present.mockImplementationOnce(async (_, host: PresentationHandlers) => {
		chosen(await host.review(screen));
		return { status: 'cancelled', delivery: { channel: 'unavailable' } };
	});
	const flow = start();
	const prompt = await flow.show('request');
	act(prompt.onDecline);
	await waitFor(() => expect(wallet.finish).toHaveBeenCalledOnce());
	expect(chosen).toHaveBeenCalledExactlyOnceWith(null);
	expect(flow.result.current.status).toBe('loading');
});

it('shows a verified recipient and the exact held error before releasing it', async () => {
	const answer = vi.fn();
	wallet.core.present.mockImplementationOnce(async (_, host: PresentationHandlers) => {
		answer(await host.heldError({
			flow_id: 'a', error: 'invalid_request', recipient: { kind: 'verifier', host: 'example.org' },
		}));
		return { status: 'refused', reason: 'invalid_request', delivery: { channel: 'posted' } };
	});
	const flow = start();
	const prompt = await flow.show('held-error');
	expect(prompt.recipient).toBe('example.org');
	expect(prompt.error).toBe('invalid_request');
	expect(prompt.description).toBe('openIdCallback.errorCodes.INVALID_REQUEST.description');
	expect(answer).not.toHaveBeenCalled();
	act(() => prompt.onClose('return'));
	await waitFor(() => expect(answer).toHaveBeenCalledExactlyOnceWith({ act: 'return' }));
});

it('withholds errors from unverified recipients while keeping the local explanation', async () => {
	const answer = vi.fn();
	wallet.core.present.mockImplementationOnce(async (_, host: PresentationHandlers) => {
		answer(await host.heldError({
			flow_id: 'a', error: 'invalid_request', recipient: { kind: 'unverified', host: 'example.org' },
		}));
		return { status: 'cancelled', delivery: { channel: 'unavailable' } };
	});
	const { state } = await start().show('error');
	expect(state.title).toBe('openIdCallback.errorCodes.INVALID_REQUEST.title');
	expect(answer).toHaveBeenCalledExactlyOnceWith({ act: 'dismiss' });
});

it.each([
	['no_match', null, 'NO_MATCHING_CREDENTIALS'],
	['access_denied', 'unmet', 'NO_MATCHING_CREDENTIALS'],
	['access_denied', 'authenticate.a6', 'UNTRUSTED_VERIFIER'],
])('shows the specific reason for %s', async (reason, rule, code) => {
	wallet.core.present.mockResolvedValueOnce({ status: 'refused', reason, rule, delivery: { channel: 'unavailable' } });
	const { state } = await start().show('error');
	expect(state.title).toBe(`openIdCallback.errorCodes.${code}.title`);
});

it('keeps a safe return link on history failure and follows it only after confirmation', async () => {
	const uri = new URL('/cb#returned', window.location.origin).href;
	wallet.core.present.mockResolvedValueOnce({ status: 'presented', historyWarning: true, delivery: { channel: 'redirect', uri } });
	const shared = await start().show('shared');
	expect(shared.result.redirectUri).toBe(uri);
	expect(shared.result.warning).toBe('openIdCallback.vpFlowError.historyFailed');
	expect(window.location.hash).toBe('');
	shared.onClose?.();
	expect(window.location.hash).toBe('#returned');
});

it('requires confirmation before returning to the verifier after a decline', async () => {
	const uri = new URL('/cb#declined', window.location.origin).href;
	wallet.core.present.mockResolvedValueOnce({ status: 'cancelled', delivery: { channel: 'redirect', uri } });
	const { state } = await start().show('error');
	expect(state.title).toBe('openIdCallback.errorCodes.USER_CANCELLED.title');
	expect(window.location.hash).toBe('');
	state.onClose();
	expect(window.location.hash).toBe('#declined');
});

it('keeps the confirmation when the return URL has an unsafe scheme', async () => {
	wallet.core.present.mockResolvedValueOnce({ status: 'presented', delivery: { channel: 'redirect', uri: 'data:,text' } });
	const shared = await start().show('shared');
	expect(shared.result.redirectUri).toBeUndefined();
	shared.onClose?.();
	expect(wallet.finish).toHaveBeenCalledOnce();
});

it.each(['invalid_answer', 'delivery_unknown'])('never suggests a retry after %s', async code => {
	if (code === 'delivery_unknown') wallet.core.present.mockRejectedValueOnce({ code });
	else wallet.core.present.mockResolvedValueOnce({ status: 'presented', delivery: { channel: code } });
	const { state } = await start().show('error');
	const message = code === 'invalid_answer' ? 'invalidAnswer' : 'deliveryUnknown';
	expect(state.description).toBe(`openIdCallback.vpFlowError.${message}`);
	expect(wallet.core.present).toHaveBeenCalledOnce();
});

it('hands the exact response to the DC session once, even with no QR transport', async () => {
	wallet.networkAllowed = false;
	const input = { verifiedOrigin: 'https://example.org', protocol: 'openid4vp-v1-signed', data: '{}' };
	const response = { response: 'opaque' };
	companion.initialize.mockResolvedValueOnce(input);
	const history = Promise.withResolvers<void>();
	wallet.core.present.mockImplementationOnce(async (_, host: PresentationHandlers) => {
		host.deliver?.(response);
		await history.promise;
		return { status: 'presented', delivery: { channel: 'dc_api', response } };
	});
	start(dc);
	await waitFor(() => expect(companion.respond).toHaveBeenCalledOnce());
	expect(companion.close).not.toHaveBeenCalled();
	history.resolve();
	await waitFor(() => expect(wallet.finish).toHaveBeenCalledOnce());
	expect(wallet.core.present).toHaveBeenCalledExactlyOnceWith(input, expect.anything());
	expect(companion.respond).toHaveBeenCalledExactlyOnceWith(response);
	expect(companion.close).toHaveBeenCalledOnce();
});

it('closes the DC session only after its local failure is dismissed', async () => {
	companion.initialize.mockRejectedValueOnce({ code: 'delivery_failed' });
	const { state } = await start(dc).show('error');
	expect(state.description).toBe('openIdCallback.vpFlowError.dcApiFailed');
	expect(companion.respond).not.toHaveBeenCalled();
	expect(companion.close).not.toHaveBeenCalled();
	state.onClose();
	expect(companion.close).toHaveBeenCalledOnce();
});

it('keeps the native app update instruction for unsupported legacy wrappers', async () => {
	companion.initialize.mockRejectedValueOnce(new OIDFlowError({ code: 'NATIVE_UPDATE_REQUIRED', message: 'Legacy wrapper' }));
	const { state } = await start(dc).show('error');
	expect(state.title).toBe('openIdCallback.errorCodes.NATIVE_UPDATE_REQUIRED.title');
	expect(wallet.core.present).not.toHaveBeenCalled();
});
