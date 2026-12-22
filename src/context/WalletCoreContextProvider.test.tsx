import { renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { useWalletCore } from '@/hooks/useWalletCore';
import SessionContext, { type SessionContextValue } from './SessionContext';
import { WalletCoreContextProvider } from './WalletCoreContextProvider';

const client = {};
vi.mock('@/hooks/useWscdManagerClient', () => ({ useWscdManagerClient: () => client }));
const open = vi.hoisted(() => vi.fn(current => ({ current, refreshStatus: vi.fn(), dispose: vi.fn() })));
vi.mock('@/lib/wallet-core/WalletCore', () => ({ createWalletCore: open }));

it('invalidates old callbacks even when the same account unlocks again', () => {
	let epoch = 1;
	const value = { keystore: {
		getWalletSession: () => epoch, getUserHandleB64u: () => 'alice', getCalculatedWalletState: () => null,
	} } as unknown as SessionContextValue;
	const { result, rerender } = renderHook(useWalletCore, {
		wrapper: ({ children }) => (
			<SessionContext.Provider value={value}>
				<WalletCoreContextProvider>{children}</WalletCoreContextProvider>
			</SessionContext.Provider>
		),
	});
	const first = open.mock.results.at(-1)!.value;
	expect(result.current).toBe(first);
	epoch++;
	expect(() => first.current()).toThrow();
	rerender();
	expect(first.dispose).toHaveBeenCalledOnce();
	expect(result.current).not.toBe(first);
});
