// @vitest-environment jsdom
import { StrictMode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { PresentationServices } from '@/lib/wallet-core/present';
import type { ReviewScreen } from '@sirosfoundation/siros-wallet-core';
import useOID4VPFlow from './useOID4VPFlow';

const wallet = vi.hoisted(() => ({
	account: 'alice', ready: false, networkAllowed: true, present: vi.fn(), release: vi.fn(), fail: vi.fn(), finish: vi.fn(),
}));

vi.mock('@/config', () => ({ get ALLOWED_TRANSPORTS() { return wallet.networkAllowed ? ['websocket'] : []; } }));
vi.mock('@/context/SessionContext', async () => ({
	default: (await import('react')).createContext({ keystore: {
		isOpen: () => !!wallet.account, getUserHandleB64u: () => wallet.account,
		getCalculatedWalletState: () => wallet.ready ? { credentials: [] } : null,
	} }),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { resolvedLanguage: 'de' }, t: (s: string) => s }) }));
vi.mock('./useErrorDialog', () => ({ default: () => ({ displayError: wallet.fail }) }));
vi.mock('./useStatusContext', () => ({ useStatusContext: () => ({ blockUpdates: () => wallet.release }) }));
vi.mock('./useWalletInventory', () => ({ useWalletInventory: () => async () => ({}) }));
vi.mock('./useWscdManagerClient', () => ({ useWscdManagerClient: () => ({}) }));
vi.mock('@/lib/wallet-core/network', () => ({ walletNetwork: () => ({}) }));
vi.mock('@/lib/wallet-core/history', () => ({ savePresentation: vi.fn() }));
vi.mock('@/lib/wallet-core/present', () => ({ present: wallet.present }));

const request = {
	protocol: 'oid4vp', type: 'presentation_request',
	url: new URL('openid4vp://?client_id=client&request_uri=https%3A%2F%2Fexample.org%2Frequest%3Fv%3D%252F'),
} as const;
const start = () => renderHook(() => useOID4VPFlow(request, wallet.finish), { wrapper: StrictMode });

beforeEach(() => {
	vi.clearAllMocks();
	wallet.account = 'alice';
	wallet.ready = true;
	wallet.networkAllowed = true;
});

it('explains a disabled wallet network before a QR request reaches the wallet', async () => {
	wallet.networkAllowed = false;
	const view = start();
	await waitFor(() => expect(wallet.fail).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
		description: 'openIdCallback.vpFlowError.transportDisabled', onClose: wallet.finish,
	})));
	expect(wallet.present).not.toHaveBeenCalled();
	expect(wallet.release).toHaveBeenCalledOnce();
	view.unmount();
});

it('waits for the wallet, reviews the original request once and returns the precise choice', async () => {
	wallet.ready = false;
	const chosen = vi.fn();
	wallet.present.mockImplementationOnce(async (_, __, host: PresentationServices) => {
		chosen(await host.review({} as ReviewScreen));
		return { status: 'presented', delivery: { channel: 'posted' } };
	});
	const view = start();
	expect(wallet.present).not.toHaveBeenCalled();
	wallet.ready = true;
	view.rerender();
	await waitFor(() => expect(view.result.current).toHaveProperty('screen'));
	const prompt = view.result.current;
	if (!prompt || !('screen' in prompt)) throw new Error('Review missing');
	const choice = { plan: 1, slots: [[2], [1, 0]] };
	act(() => prompt.onClose(choice));
	await waitFor(() => expect(wallet.finish).toHaveBeenCalledTimes(1));
	expect(wallet.present).toHaveBeenCalledTimes(1);
	expect(wallet.present.mock.calls[0][1]).toBe(request.url.href);
	expect(chosen).toHaveBeenCalledWith(choice);
	expect(wallet.release).toHaveBeenCalledTimes(1);
	view.unmount();
});

it('aborts an open review on account switch without reusing the request', async () => {
	wallet.present.mockImplementationOnce((_, __, host: PresentationServices) => host.review({} as ReviewScreen));
	const view = start();
	await waitFor(() => expect(view.result.current).toHaveProperty('screen'));
	wallet.account = 'bob';
	view.rerender();
	expect(view.result.current).toBeUndefined();
	await waitFor(() => expect(wallet.release).toHaveBeenCalledTimes(1));
	expect(wallet.present).toHaveBeenCalledTimes(1);
	expect(wallet.present.mock.calls[0][2].signal.aborted).toBe(true);
	expect(wallet.fail).not.toHaveBeenCalled();
	view.unmount();
});

it('withholds errors from unverified recipients and asks before returning one to a verified recipient', async () => {
	const answers = vi.fn();
	wallet.present.mockImplementationOnce(async (_, __, host: PresentationServices) => {
		for (const kind of ['unverified', 'verifier'] as const) {
			answers(await host.heldError({ flow_id: 'a', error: 'invalid_request', recipient: { kind, host: 'example.org' } }));
		}
		return { status: 'refused', delivery: { channel: 'posted' } };
	});
	const view = start();
	await waitFor(() => expect(view.result.current).toHaveProperty('recipient', 'example.org'));
	expect(answers).toHaveBeenCalledExactlyOnceWith({ act: 'dismiss' });
	const prompt = view.result.current;
	if (!prompt || 'screen' in prompt) throw new Error('Error release missing');
	act(() => prompt.onClose('return'));
	await waitFor(() => expect(answers).toHaveBeenLastCalledWith({ act: 'return' }));
	view.unmount();
});
