// @vitest-environment happy-dom
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { toBase64Url } from '@/lib/utils';
import { useLocalStorageKeystore } from './LocalStorageKeystore';

vi.mock('react-error-boundary', () => ({ useErrorBoundary: () => ({ showBoundary: (e: unknown) => { throw e; } }) }));
vi.mock('react-router', () => ({ useNavigate: () => vi.fn() }));
vi.mock('@/indexedDB', () => ({ getItem: async () => null }));
vi.mock('@/hooks/useOnUserInactivity', () => ({ useOnUserInactivity: vi.fn() }));
vi.mock('@/hooks/useIndexedDb', () => {
	let stored: unknown;
	const database = {
		read: async () => stored,
		write: async (_names: string[], write: (tx: object) => void) => {
			write({ objectStore: () => ({ put: (record: unknown) => { stored = record; } }) });
		},
		destroy: async () => { stored = undefined; },
	};
	return { useIndexedDb: () => database };
});

afterEach(() => {
	sessionStorage.clear();
	localStorage.clear();
});

async function unlock() {
	const random = () => crypto.getRandomValues(new Uint8Array(32));
	const id = random();
	const output = random();
	const credential = {
		id: toBase64Url(id), rawId: id.buffer,
		getClientExtensionResults: () => ({ prf: { results: { first: output.buffer } } }),
		response: { getTransports: () => [] },
	} as unknown as PublicKeyCredential;
	const user = { displayName: 'Alice', userHandle: random() };
	const events = new EventTarget();
	const { result, unmount } = renderHook(() => useLocalStorageKeystore(events));
	const encrypted = await act(() => result.current.initPrf(credential, random(), async () => false, user));
	await waitFor(() => expect(result.current.getWalletSession()).not.toBeNull());
	return { result, encrypted, credential, user, unmount };
}

it('keeps a captured reader live across a softkey commit, including before React renders', async () => {
	const { result } = await unlock();
	const reader = result.current;
	const session = reader.getWalletSession();
	const key = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
	const { d, ...publicKey } = await crypto.subtle.exportKey('jwk', key.privateKey);
	const [, , commit] = await reader.importFromWscdContainer({
		keys: [{ kid: 'key', algorithm: 'ES256', created_at: 0, d: d!, publicKey }], lifecycle: {},
	});
	expect(reader.getCalculatedWalletState()!.keypairs).toHaveLength(0);
	await act(async () => {
		await commit();
		expect(reader.getCalculatedWalletState()!.keypairs[0].keypair.privateKey.d).toBe(d);
		expect(reader.getWalletSession()).toBe(session);
	});
	expect(result.current.getCalculatedWalletState()).toBe(reader.getCalculatedWalletState());
	expect((await reader.exportToWscdContainer()).keys[0].d).toBe(d);
});

it.each(['logout', 'unlock again', 'change accounts', 'unmount'])('expires old readers and pending commits on %s', async event => {
	const { result, encrypted, credential, user, unmount } = await unlock();
	const reader = result.current;
	const session = reader.getWalletSession();
	const [, , commit] = await reader.addCredentials([]);
	if (event === 'logout') {
		await act(async () => {
			const pending = reader.close();
			expect(reader.getWalletSession()).toBeNull();
			await pending;
		});
	} else if (event === 'unmount') {
		unmount();
	} else {
		const account = event === 'unlock again' ? user : { ...user, userHandle: new Uint8Array([9]) };
		await act(() => reader.unlockPrf(encrypted, credential, async () => false, account));
		expect(result.current.getWalletSession()).not.toBeNull();
		expect(result.current.getWalletSession()).not.toBe(session);
	}
	expect(reader.getWalletSession()).toBeNull();
	expect(reader.isOpen()).toBe(false);
	expect(reader.getUserHandleB64u()).toBeNull();
	expect(reader.getCalculatedWalletState()).toBeNull();
	await expect(reader.exportToWscdContainer()).rejects.toThrow('Wallet session ended');
	await expect(commit()).rejects.toThrow('Wallet session ended');
});

it('does not reopen the wallet when a pending passkey operation finishes after logout', async () => {
	const { result, encrypted, credential, user } = await unlock();
	await act(async () => {
		const pending = result.current.unlockPrf(encrypted, credential, async () => false, user);
		await Promise.all([
			result.current.close(),
			expect(pending).rejects.toThrow('Wallet session ended'),
		]);
	});
	expect(result.current.getWalletSession()).toBeNull();
});
