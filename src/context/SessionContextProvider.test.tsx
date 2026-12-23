import React, { useContext } from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDeferred } from '@/lib/utils/createDeferred';
import SessionContext from './SessionContext';
import { SessionContextProvider } from './SessionContextProvider';
import { AuthTokensContext } from './AuthTokensContext';
import type { AuthTokens } from '@/lib/auth';

const mocks = vi.hoisted(() => ({
	api: {
		isLoggedIn: vi.fn(),
		clearSession: vi.fn(),
	},
	privateData: {
		close: vi.fn(),
		forgetUser: vi.fn(),
	},
	authTokens: {
		onTokenRejection: vi.fn(() => () => {}),
		onSessionExpired: vi.fn(() => () => {}),
	},
	authMaterial: { clear: vi.fn() },
}));

vi.mock('../api', () => ({
	useApi: () => ({ ...mocks.api }),
	useTokenRequest: () => ({}),
}));
vi.mock('@/lib/auth', () => ({}));
vi.mock('@/hooks/usePrivateData', () => ({
	usePrivateData: () => ({
		privateData: mocks.privateData,
		isOpen: true,
		isResumed: true,
		state: { settings: {} },
	}),
}));
vi.mock('@/hooks/useStorage', () => ({
	useLocalStorage: () => [null],
	useSessionStorage: () => [null],
}));
vi.mock('@/hooks/useOIDFlowClientAuthStore', () => ({
	useOIDFlowClientAuthStore: () => mocks.authMaterial,
}));
vi.mock('@/hooks/useAuthServerClient', () => ({ useAuthServerClient: () => null }));
vi.mock('@/hooks/useErrorDialog', () => ({
	default: () => ({ displayError: vi.fn() }),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/lib/tenant', () => ({ getTenantFromUrlPath: () => 'default' }));
vi.mock('@/lib/utils/ohttpHelpers', () => ({ fetchKeyConfig: vi.fn() }));
vi.mock('@/config', () => ({
	OHTTP_KEY_CONFIG: '',
	INACTIVE_LOGOUT_MILLIS: 15 * 60 * 1000,
}));
vi.mock('../logger', () => ({ logger: { debug: vi.fn(), error: vi.fn() } }));
vi.mock('@/components/Popups/SessionRecoveryPopup', () => ({
	SessionRecoveryPopup: () => null,
}));

describe('SessionContextProvider logout', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.api.isLoggedIn.mockReturnValue(true);
		mocks.privateData.close.mockResolvedValue(undefined);
	});

	afterEach(cleanup);

	const wrapper = ({ children }: React.PropsWithChildren) => (
		<AuthTokensContext.Provider value={mocks.authTokens as unknown as AuthTokens}>
			<SessionContextProvider>{children}</SessionContextProvider>
		</AuthTokensContext.Provider>
	);

	it('awaits the shared cleanup on logout', async () => {
		const deferred = createDeferred<void>();
		mocks.api.clearSession.mockReturnValue(deferred.promise);
		const { result } = renderHook(() => useContext(SessionContext), { wrapper });
		const settled = vi.fn();
		let logout: Promise<void>;

		await act(async () => {
			logout = result.current.logout().then(settled);
			await Promise.resolve();
		});

		expect(mocks.api.clearSession).toHaveBeenCalledTimes(1);
		expect(settled).not.toHaveBeenCalled();

		await act(async () => {
			deferred.resolve();
			await logout;
		});

		expect(settled).toHaveBeenCalledOnce();
		expect(mocks.api.clearSession).toHaveBeenCalledTimes(1);
	});

	it('allows cleanup again after a new login', async () => {
		mocks.api.clearSession.mockResolvedValue(undefined);
		const { result, rerender } = renderHook(() => useContext(SessionContext), { wrapper });

		await act(async () => { await result.current.logout(); });
		mocks.api.isLoggedIn.mockReturnValue(false);
		rerender();
		mocks.api.isLoggedIn.mockReturnValue(true);
		rerender();
		await act(async () => { await result.current.logout(); });

		expect(mocks.api.clearSession).toHaveBeenCalledTimes(2);
	});

	it('ends the session even when closing private data fails', async () => {
		mocks.privateData.close.mockRejectedValue(new Error('Worker failed'));
		mocks.api.clearSession.mockResolvedValue(undefined);
		const { result } = renderHook(() => useContext(SessionContext), { wrapper });

		await act(async () => { await result.current.logout(); });

		expect(mocks.api.clearSession).toHaveBeenCalledOnce();
	});

	it('logs out after the configured inactivity', async () => {
		vi.useFakeTimers();
		try {
			mocks.api.clearSession.mockResolvedValue(undefined);
			renderHook(() => useContext(SessionContext), { wrapper });

			await act(async () => {
				await vi.advanceTimersByTimeAsync(15 * 60 * 1000 - 1);
			});
			expect(mocks.privateData.close).not.toHaveBeenCalled();

			await act(async () => {
				await vi.advanceTimersByTimeAsync(1);
			});
			expect(mocks.privateData.close).toHaveBeenCalledOnce();
			expect(mocks.api.clearSession).toHaveBeenCalledOnce();
		} finally {
			vi.useRealTimers();
		}
	});
});
