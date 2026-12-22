// Copyright 2026 SIROS Foundation. BSD 2-Clause License.
import { StrictMode } from 'react';
import { render, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { useWalletCore } from '@/hooks/useWalletCore';
import type { WalletCore } from '@/lib/wallet-core/WalletCore';
import SessionContext, { type SessionContextValue } from './SessionContext';
import { WalletCoreContextProvider } from './WalletCoreContextProvider';

const services = vi.hoisted(() => ({
	client: {}, tenant: 'one',
	open: vi.fn((current: () => SessionContextValue) => ({
		current, strongAuthentication: false, present: vi.fn(), refreshStatus: vi.fn(async () => {}), dispose: vi.fn(async () => {}),
	})),
}));
vi.mock('@/lib/wallet-core/WalletCore', () => ({ createWalletCore: services.open }));
vi.mock('@/hooks/useWscdManagerClient', () => ({ useWscdManagerClient: () => services.client }));
vi.mock('@/lib/tenant', () => ({ getTenantFromUrlPath: () => services.tenant }));

it('keeps the session across commits and retires it on lock, same-account unlock and tenant change', async () => {
	let epoch: number | null = 1;
	let wallet: WalletCore | null;
	let credentials: unknown[] = [];
	const keystore = {
		getCalculatedWalletState: () => ({ credentials }),
		getWalletSession: () => epoch, getUserHandleB64u: () => 'alice' };
	function Consumer() {
		wallet = useWalletCore();
		return null;
	}
	function tree() {
		const value = { keystore: { ...keystore } } as unknown as SessionContextValue;
		return <StrictMode>
			<SessionContext.Provider value={value}>
				<WalletCoreContextProvider>
					<Consumer />
				</WalletCoreContextProvider>
			</SessionContext.Provider>
		</StrictMode>;
	}
	const { rerender, unmount } = render(tree());
	const latest = () => services.open.mock.results.at(-1)!.value;
	const first = latest();
	await waitFor(() => expect(first.refreshStatus).toHaveBeenCalledOnce());
	expect(wallet).toBe(first);
	const previous = first.current();
	rerender(tree());
	expect(wallet).toBe(first);
	expect(first.current()).not.toBe(previous);
	expect(first.dispose).not.toHaveBeenCalled();

	credentials = [{ credentialId: 7 }];
	rerender(tree());
	expect(wallet).toBe(first);
	expect(first.refreshStatus).toHaveBeenCalledTimes(2);
	expect(first.refreshStatus).toHaveBeenLastCalledWith({ onlyStale: true });

	epoch = 2;
	expect(() => first.current()).toThrow();
	rerender(tree());
	const second = latest();
	expect(second).not.toBe(first);
	expect(first.dispose).toHaveBeenCalledOnce();
	expect(wallet).toBe(second);

	services.tenant = 'two';
	expect(() => second.current()).toThrow();
	rerender(tree());
	const third = latest();
	expect(wallet).toBe(third);
	expect(second.dispose).toHaveBeenCalledOnce();

	epoch = null;
	rerender(tree());
	expect(wallet).toBeNull();
	expect(third.dispose).toHaveBeenCalledOnce();
	expect(() => third.current()).toThrow();
	unmount();
	expect(third.dispose).toHaveBeenCalledOnce();
});
