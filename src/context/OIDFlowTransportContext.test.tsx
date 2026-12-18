import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import React from 'react';
import SessionContext from './SessionContext';
import { OIDFlowTransportProvider, useOIDFlowTransport } from './OIDFlowTransportContext';
import { getEngineCapabilities } from '@/lib/services/CapabilitiesService';

// vi.mock factories are hoisted above the imports, so what they share with
// the tests has to be hoisted too.
const { connect, wasmConnect, wasmDisconnect, wasmCreated, wmpConnect, wmpDisconnect, wmpCreated, flags, httpClient } = vi.hoisted(() => ({
	connect: vi.fn(async () => {}),
	wasmConnect: vi.fn(async () => {}),
	wasmDisconnect: vi.fn(async () => {}),
	wasmCreated: [] as unknown[][],
	wmpConnect: vi.fn(async () => {}),
	wmpDisconnect: vi.fn(async () => {}),
	wmpCreated: [] as unknown[][],
	flags: { wasm: false, wmp: false, rustCore: false },
	// Stable across renders, like the real hook: a new object each time would
	// rebuild trustEvaluators and re-run the WebSocket effect forever.
	httpClient: {},
}));

vi.mock('@/config', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/config')>()),
	WS_URL: 'wss://wallet.example.org/api/v2/wallet',
	HTTP_PROXY_TRANSPORT_ALLOWED: false,
	WEBSOCKET_TRANSPORT_ALLOWED: true,
	DIRECT_TRANSPORT_ALLOWED: false,
	BACKEND_URL: 'https://wallet.example.org',
	WMP_URL: 'https://wallet.example.org/api/v2/wallet/rpc',
	// What ALLOWED_TRANSPORTS and TRANSPORT_PREFERENCE resolve to: flags.wasm
	// stands for core_local allowed, flags.wmp for core_remote, in that order
	// of preference, ahead of websocket.
	get TRANSPORT_PREFERENCE() {
		return [...(flags.wasm ? ['core_local'] : []), ...(flags.wmp ? ['core_remote'] : []), 'websocket'];
	},
	get ENGINE_TRANSPORT() { return flags.wasm ? 'core_local' : flags.wmp ? 'core_remote' : 'websocket'; },
	// The ordered candidate list the context now steps through. Its first
	// element is the old single ENGINE_TRANSPORT, so single-transport tests are
	// unaffected; a trailing 'websocket' stands in as the fallback.
	get ENGINE_TRANSPORT_CANDIDATES() {
		return [...(flags.wasm ? ['core_local'] : []), ...(flags.wmp ? ['core_remote'] : []), 'websocket'];
	},
	get WMP_ENGINE() { return flags.rustCore ? 'siros-wallet-core' : 'go-wallet-backend'; },
}));

vi.mock('@/lib/services/CapabilitiesService', () => ({
	Capabilities: { WEBSOCKET: 'websocket' },
	getEngineCapabilities: vi.fn(async () => ['websocket']),
}));

vi.mock('@/hooks/useHttpClient', () => ({
	useHttpClient: () => httpClient,
}));

vi.mock('@/hooks/useWscdManagerClient', () => ({
	useWscdManagerClient: () => null,
}));

// A stand-in for the in-browser engine, keeping its generated package out of the import graph.
vi.mock('@/lib/openid-flow/transports/OIDFlowWasmTransport', () => ({
	OIDFlowWasmTransport: class {
		constructor(...args: unknown[]) { wasmCreated.push(args); }
		connect = wasmConnect;
		disconnect = wasmDisconnect;
		updateAuthToken = vi.fn();
		resetReconnectAttempts = vi.fn();
		onError = vi.fn(() => () => {});
		isConnected = vi.fn(() => true);
		onSignRequest = vi.fn(() => () => {});
		onMatchRequest = vi.fn(() => () => {});
	},
}));

vi.mock('@/lib/openid-flow/transports/OIDFlowWmpTransport', () => ({
	OIDFlowWmpTransport: class {
		constructor(...args: unknown[]) { wmpCreated.push(args); }
		connect = wmpConnect;
		disconnect = wmpDisconnect;
		onError = vi.fn(() => () => {});
		isConnected = vi.fn(() => true);
		updateAuthToken = vi.fn();
		resetReconnectAttempts = vi.fn();
		onSignRequest = vi.fn(() => () => {});
		onMatchRequest = vi.fn(() => () => {});
	},
}));

vi.mock('@/lib/openid-flow/transports/OIDFlowWebSocketTransport', () => ({
	OIDFlowWebSocketTransport: class {
		connect = connect;
		disconnect = vi.fn();
		onError = vi.fn(() => () => {});
		isConnected = vi.fn(() => true);
		updateAuthToken = vi.fn();
		resetReconnectAttempts = vi.fn();
		onSignRequest = vi.fn(() => () => {});
		onMatchRequest = vi.fn(() => () => {});
	},
}));

describe('OIDFlowTransportProvider transportReady', () => {
	beforeEach(() => {
		connect.mockClear();
		wasmConnect.mockClear();
		wasmDisconnect.mockClear();
		wmpConnect.mockClear();
		wmpDisconnect.mockClear();
		wmpCreated.length = 0;
		wasmCreated.length = 0;
		flags.wasm = false;
		flags.wmp = false;
		flags.rustCore = false;
	});

	// A page load such as the credential offer callback starts its flow as
	// soon as transportReady is true. Reporting ready while the backend token
	// is still being fetched started OID4VCI with no transport at all
	// ("No transport available for credential issuance").
	it('is not ready while the backend token is still being resolved', async () => {
		const token = deferred<{ raw: string }>();
		const { result } = renderTransport(() => token.promise);

		// Let the capabilities fetch settle; the token is still pending.
		await act(async () => { await Promise.resolve(); });
		expect(result.current.capabilitiesLoaded).toBe(true);
		expect(result.current.transportReady).toBe(false);

		await act(async () => { token.resolve({ raw: 'backend-token' }); });

		await waitFor(() => expect(result.current.transportReady).toBe(true));
		expect(connect).toHaveBeenCalled();
		expect(result.current.transportType).toBe('websocket');
	});

	it('becomes ready without a WebSocket when no backend token can be obtained', async () => {
		const token = deferred<{ raw: string }>();
		const { result } = renderTransport(() => token.promise);

		await act(async () => { await Promise.resolve(); });
		expect(result.current.transportReady).toBe(false);

		await act(async () => { token.reject(new Error('not logged in')); });

		await waitFor(() => expect(result.current.transportReady).toBe(true));
		expect(connect).not.toHaveBeenCalled();
	});

	// The in-browser engine asks for a token on each request. A first token
	// request that fails (a 401 while the session is still being restored, on
	// a page opened from an offer link) must not leave the wallet without a
	// transport: the context asks for that token only once.
	it('starts the wallet core in the browser (core_local) even when the first token request fails', async () => {
		flags.wasm = true;
		const { result } = renderTransport(() => Promise.reject(new Error('401')));

		await waitFor(() => expect(result.current.transportReady).toBe(true));
		expect(wasmConnect).toHaveBeenCalled();
		expect(connect).not.toHaveBeenCalled();
		expect(result.current.transportType).toBe('core_local');
	});

	it('waits for the in-browser engine to start before reporting ready', async () => {
		flags.wasm = true;
		const started = deferred<void>();
		wasmConnect.mockImplementationOnce(() => started.promise);
		const { result } = renderTransport(async () => ({ raw: 'backend-token' }));

		await act(async () => { await Promise.resolve(); });
		expect(result.current.transportReady).toBe(false);

		await act(async () => { started.resolve(); });
		await waitFor(() => expect(result.current.transportReady).toBe(true));
		expect(result.current.transportType).toBe('core_local');
	});

	it('runs the flows on the wallet core on the backend (core_remote) when it is the preferred transport', async () => {
		flags.wmp = true;
		const { result } = renderTransport(async () => ({ raw: 'backend-token' }));

		await waitFor(() => expect(result.current.transportReady).toBe(true));
		expect(wmpCreated).toHaveLength(1);
		expect(wmpCreated[0].slice(0, 2)).toEqual([
			'https://wallet.example.org/api/v2/wallet/rpc',
			'wss://wallet.example.org/api/v2/wallet',
		]);
		expect(wmpConnect).toHaveBeenCalled();
		expect(connect).not.toHaveBeenCalled();
		expect(result.current.transportType).toBe('core_remote');
	});

	// siros-wallet-core's engine server runs the same engine core as the
	// in-browser engine, so the same transport drives it, over WMP.
	it("drives siros-wallet-core's engine server (WMP_ENGINE siros-wallet-core) with the wallet core's transport", async () => {
		flags.wmp = true;
		flags.rustCore = true;
		const { result } = renderTransport(async () => ({ raw: 'backend-token' }));

		await waitFor(() => expect(result.current.transportReady).toBe(true));
		expect(wmpCreated).toHaveLength(0);
		expect(wasmCreated).toHaveLength(1);
		const opts = wasmCreated[0][0] as { remoteEngine?: boolean; engineFactory?: unknown };
		expect(opts.remoteEngine).toBe(true);
		expect(typeof opts.engineFactory).toBe('function');
		expect(wasmConnect).toHaveBeenCalled();
		expect(connect).not.toHaveBeenCalled();
		expect(result.current.transportType).toBe('core_remote');
	});

	// A token refresh must not rebuild the WMP transport (that would close its
	// session and end a flow in progress): it asks for a fresh token itself.
	it('gives the WMP transport a token source instead of a fixed token', async () => {
		flags.wmp = true;
		let n = 0;
		const { result, authTokens } = renderTransport(async () => ({ raw: `backend-token-${++n}` }));
		await waitFor(() => expect(result.current.transportReady).toBe(true));

		const auth = wmpCreated[0][5] as { getAuthToken: () => Promise<string>; onAuthRejected: () => boolean };
		const first = await auth.getAuthToken();
		const second = await auth.getAuthToken();
		expect(second).not.toBe(first);

		auth.onAuthRejected();
		expect(authTokens.registerBackendTokenRejection).toHaveBeenCalledTimes(1);
		expect(wmpCreated).toHaveLength(1);
	});

	it('builds the WMP transport on login and ends its session on logout', async () => {
		flags.wmp = true;
		const { result, setLoggedIn } = renderTransport(async () => ({ raw: 'backend-token' }), { loggedIn: false });
		await waitFor(() => expect(result.current.transportReady).toBe(true));
		expect(wmpCreated).toHaveLength(0);

		await setLoggedIn(true);
		await waitFor(() => expect(wmpConnect).toHaveBeenCalledTimes(1));
		expect(wmpCreated).toHaveLength(1);

		await setLoggedIn(false);
		await waitFor(() => expect(wmpDisconnect).toHaveBeenCalledTimes(1));
		expect(wmpCreated).toHaveLength(1);
	});

	// #11: the wallet core on the backend talks WMP, so it needs neither the
	// WebSocket URL nor the engine's WebSocket capability.
	it('runs core_remote when the engine does not offer the WebSocket capability', async () => {
		flags.wmp = true;
		vi.mocked(getEngineCapabilities).mockResolvedValueOnce([]);
		const { result } = renderTransport(async () => ({ raw: 'backend-token' }));

		await waitFor(() => expect(result.current.transportReady).toBe(true));
		expect(wmpConnect).toHaveBeenCalled();
		expect(result.current.transportType).toBe('core_remote');
	});

	it('runs core_local when it comes before core_remote in TRANSPORT_PREFERENCE', async () => {
		flags.wasm = true;
		flags.wmp = true;
		const { result } = renderTransport(async () => ({ raw: 'backend-token' }));

		await waitFor(() => expect(result.current.transportReady).toBe(true));
		expect(wasmConnect).toHaveBeenCalled();
		expect(wmpCreated).toHaveLength(0);
		expect(connect).not.toHaveBeenCalled();
	});

	it('does not start the in-browser engine while logged out', async () => {
		flags.wasm = true;
		const { result } = renderTransport(async () => ({ raw: 'backend-token' }), { loggedIn: false });

		await waitFor(() => expect(result.current.transportReady).toBe(true));
		expect(wasmConnect).not.toHaveBeenCalled();
		expect(result.current.transportType).not.toBe('core_local');
	});

	it('starts the in-browser engine on login and tears it down on logout', async () => {
		flags.wasm = true;
		const { result, setLoggedIn } = renderTransport(async () => ({ raw: 'backend-token' }), { loggedIn: false });
		await waitFor(() => expect(result.current.transportReady).toBe(true));

		await setLoggedIn(true);
		await waitFor(() => expect(result.current.transportType).toBe('core_local'));
		expect(wasmConnect).toHaveBeenCalledTimes(1);

		await setLoggedIn(false);
		await waitFor(() => expect(wasmDisconnect).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(result.current.transportType).not.toBe('core_local'));
		expect(result.current.isConnected).toBe(false);
	});

	it('does not request a backend token while logged out', async () => {
		const ensureBackendToken = vi.fn(async () => ({ raw: 'backend-token' }));
		const { result } = renderTransport(ensureBackendToken, { loggedIn: false });

		await waitFor(() => expect(result.current.transportReady).toBe(true));
		expect(ensureBackendToken).not.toHaveBeenCalled();
		expect(connect).not.toHaveBeenCalled();
	});

	// AuthTokens is the same instance before and after login, so logging in
	// must be enough on its own to trigger token resolution.
	it('resolves the backend token once the user logs in', async () => {
		const ensureBackendToken = vi.fn(async () => ({ raw: 'backend-token' }));
		const { result, setLoggedIn } = renderTransport(ensureBackendToken, { loggedIn: false });

		await waitFor(() => expect(result.current.transportReady).toBe(true));
		expect(ensureBackendToken).not.toHaveBeenCalled();

		await setLoggedIn(true);

		await waitFor(() => expect(result.current.transportType).toBe('websocket'));
		expect(ensureBackendToken).toHaveBeenCalledTimes(1);
		expect(connect).toHaveBeenCalled();
	});

	it('ignores a backend token that resolves after logout', async () => {
		const token = deferred<{ raw: string }>();
		const { result, setLoggedIn } = renderTransport(() => token.promise);

		await act(async () => { await Promise.resolve(); });
		expect(result.current.transportReady).toBe(false);

		await setLoggedIn(false);
		await act(async () => { token.resolve({ raw: 'backend-token' }); });

		await waitFor(() => expect(result.current.transportReady).toBe(true));
		expect(connect).not.toHaveBeenCalled();
		expect(result.current.transportType).not.toBe('websocket');
	});

	// A flow that fails on the active transport for a transport-level reason
	// (a fetch/CORS failure under core_local) is replayed on the next
	// configured transport, which here is core_remote.
	it('runOnEngineWithFallback replays the flow on the next transport', async () => {
		flags.wasm = true; // core_local first ...
		flags.wmp = true;  // ... core_remote as the fallback
		const { result } = renderTransport(async () => ({ raw: 'backend-token' }));

		await waitFor(() => expect(result.current.transportReady).toBe(true));
		expect(result.current.engineTransport).toBe('core_local');

		const op = vi.fn()
			.mockRejectedValueOnce(new TypeError('Failed to fetch')) // core_local blocked
			.mockResolvedValueOnce('ok');                            // core_remote succeeds

		let outcome: unknown;
		await act(async () => {
			outcome = await result.current.runOnEngineWithFallback(op as never);
		});

		expect(outcome).toBe('ok');
		expect(op).toHaveBeenCalledTimes(2);
		expect(result.current.engineTransport).toBe('core_remote');
	});

	// A non-transport failure (a protocol/user error) is not replayed: another
	// transport would fail it the same way, so it propagates immediately.
	it('runOnEngineWithFallback does not replay a non-transport error', async () => {
		flags.wasm = true;
		flags.wmp = true;
		const { result } = renderTransport(async () => ({ raw: 'backend-token' }));

		await waitFor(() => expect(result.current.transportReady).toBe(true));

		const op = vi.fn().mockRejectedValue(new Error('invalid_request'));

		await expect(
			act(async () => { await result.current.runOnEngineWithFallback(op as never); }),
		).rejects.toThrow('invalid_request');
		expect(op).toHaveBeenCalledTimes(1);
		expect(result.current.engineTransport).toBe('core_local');
	});
});

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason: unknown) => void;
	const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
	return { promise, resolve, reject };
}

function renderTransport(
	ensureBackendToken: () => Promise<{ raw: string }>,
	{ loggedIn = true }: { loggedIn?: boolean } = {},
) {
	// One instance for the whole render, like the memoized AuthTokens in SessionContextProvider.
	const authTokens = { ensureBackendToken, registerBackendTokenRejection: vi.fn(() => true) };
	let setIsLoggedIn!: (value: boolean) => void;

	const Wrapper = ({ children }: { children: React.ReactNode }) => {
		const [isLoggedIn, setState] = React.useState(loggedIn);
		setIsLoggedIn = setState;
		const session = React.useMemo(() => ({ authTokens, isLoggedIn }) as any, [isLoggedIn]);
		return (
			<SessionContext.Provider value={session}>
				<OIDFlowTransportProvider>{children}</OIDFlowTransportProvider>
			</SessionContext.Provider>
		);
	};

	const rendered = renderHook(() => useOIDFlowTransport(), { wrapper: Wrapper });

	return {
		...rendered,
		authTokens,
		setLoggedIn: async (value: boolean) => {
			await act(async () => { setIsLoggedIn(value); });
		},
	};
}
