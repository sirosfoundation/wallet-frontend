/**
 * Flow Transport Context
 *
 * This context provides the transport abstraction to React components.
 * It handles transport selection, lifecycle management, and provides
 * hooks for accessing the active transport.
 *
 * The context queries /status on the engine endpoint to discover capabilities
 * before enabling WebSocket transport.
 */

import React, { createContext, useContext, useMemo, useEffect, useState, useCallback, useRef } from 'react';
import type { IOIDFlowTransport } from '@/lib/openid-flow/types/IOIDFlowTransport';
import { nullOIDFlowTransport } from '@/lib/openid-flow/types/IOIDFlowTransport';
import { OIDFlowWebSocketTransport } from '@/lib/openid-flow/transports/OIDFlowWebSocketTransport';
import { OIDFlowWmpTransport } from '@/lib/openid-flow/transports/OIDFlowWmpTransport';
import { OIDFlowWasmTransport } from '@/lib/openid-flow/transports/OIDFlowWasmTransport';
import { createRegisteredClientIdLookup } from '@/lib/openid-flow/wasm/wasmPorts';
import { createRemoteEngineFactory } from '@/lib/openid-flow/wasm/RemoteEngine';
import type { SignRequestHandler, MatchRequestHandler } from '@/lib/openid-flow/transports/OIDFlowWebSocketTransport';
import {
	Capabilities,
	getEngineCapabilities,
} from '@/lib/services/CapabilitiesService';
import {
	WS_URL,
	WMP_URL,
	HTTP_PROXY_TRANSPORT_ALLOWED,
	WEBSOCKET_TRANSPORT_ALLOWED,
	DIRECT_TRANSPORT_ALLOWED,
	TRANSPORT_PREFERENCE,
	BACKEND_URL,
	ENGINE_TRANSPORT_CANDIDATES,
	WMP_ENGINE,
	WMP_REQUEST_TIMEOUT_MS,
} from '@/config';
import type { EngineTransportType } from '@/config';
import { isEngineTransport, type OIDFlowActiveTransportType, type OIDFlowTransportType } from '@/lib/openid-flow/types/OIDFlowTypes';
import { logger } from '@/logger';
import { createIssuerTrustEvaluator, createVerifierTrustEvaluator } from '@/lib/services/TrustEvaluator';
import { TrustEvaluators } from '@/lib/openid-flow';
import { useHttpClient } from '@/hooks/useHttpClient';
import SessionContext from './SessionContext';
import { getTenantFromUrlPath } from '@/lib/tenant';
import { OIDFlowError } from '@/lib/openid-flow/errors';
import { useWscdManagerClient } from '@/hooks/useWscdManagerClient';

// Re-export sign and match types with WS prefix for clarity
export type {
	SignRequest as WSSignRequest,
	SignResponse as WSSignResponse,
	SignRequestHandler as WSSignRequestHandler,
	MatchRequest as WSMatchRequest,
	MatchResponse as WSMatchResponse,
	MatchRequestHandler as WSMatchRequestHandler,
} from '@/lib/openid-flow/transports/OIDFlowWebSocketTransport';

/**
 * Value provided by the OIDFlowTransportContext
 */
interface OIDFlowTransportContextValue {
	/** The active transport instance */
	transport: IOIDFlowTransport;
	/** The type of the active transport */
	transportType: OIDFlowActiveTransportType;
	/** Whether the transport is currently connected */
	isConnected: boolean;
	/** Attempt to reconnect (for WebSocket) */
	reconnect: () => Promise<void>;
	/** List of available transports based on configuration and capabilities */
	availableTransports: OIDFlowTransportType[];
	/** Error from the last transport operation */
	lastError: Error | null;
	/** Clear the last error */
	clearError: () => void;
	/** Whether capabilities have been loaded from the engine */
	capabilitiesLoaded: boolean;
	/** Engine capabilities (for debugging/display) */
	engineCapabilities: string[];
	/** Register a sign request handler (for WebSocket) */
	registerSignHandler: (handler: SignRequestHandler) => () => void;
	/** Register a match request handler for client-side credential matching (for WebSocket) */
	registerMatchHandler: (handler: MatchRequestHandler) => () => void;
	/** Whether transport selection has settled (safe to start flows) */
	transportReady: boolean;
	/** Trust evaluators for verifier/issuer trust checks */
	trustEvaluators: TrustEvaluators;
	/** The engine transport currently active (the first candidate, or a fallback) */
	engineTransport: EngineTransportType | null;
	/**
	 * Switch to the next configured engine transport in preference order.
	 * Returns true if it advanced, false if the active one was already the last
	 * candidate. Used both on connect failure and, later, when a flow fails for
	 * a reason another transport would avoid (e.g. core_local blocked by CORS).
	 */
	fallbackToNextTransport: () => boolean;
	/**
	 * Run the first leg of a flow on the active engine transport, and if it
	 * fails for a reason another transport would avoid (see
	 * isTransportFallbackError), advance to the next configured transport, wait
	 * for it to connect, and retry - until it succeeds, a non-retryable error is
	 * thrown, or the candidates are exhausted. `op` is handed the live transport
	 * on each attempt, so it must (re)bind any per-flow listeners inside it
	 * rather than close over an earlier transport. Only call this for the FIRST,
	 * side-effect-free leg of a flow: a replay restarts from the beginning.
	 */
	runOnEngineWithFallback: <T>(op: (transport: IOIDFlowTransport) => Promise<T>) => Promise<T>;
	/**
	 * True once the wallet has fallen back from the in-browser engine
	 * (core_local) to a backend transport. In that case credential data is
	 * processed on the server rather than staying in the browser, so the UI can
	 * tell the user. False when core_local is still active, or when the
	 * deployment never started on core_local.
	 */
	usingBackendFallback: boolean;
}

const TRANSPORT_CONNECT_TIMEOUT = 10 * 1000;

// How long runOnEngineWithFallback waits for a fallback transport to connect
// before giving up and surfacing the original failure.
const FALLBACK_READY_TIMEOUT = 15 * 1000;

/**
 * Whether a flow failure is one a different transport might avoid - a network
 * or fetch failure reaching the issuer/verifier, which under core_local is what
 * a CORS block looks like. The browser reports a bare CORS block as a generic
 * fetch rejection ("Failed to fetch", never "CORS"); the wallet core wraps the
 * same thing as an UnreachableFromBrowserError whose message says it could not
 * be reached from the browser and that the remote engine can - the precise
 * signal this fallback exists for. Protocol and user errors are NOT retryable:
 * another transport would fail them the same way.
 */
export function isTransportFallbackError(err: unknown): boolean {
	if (err instanceof TypeError) return true; // fetch() network failure, incl. CORS
	const message = (err instanceof Error ? err.message : String(err ?? '')).toLowerCase();
	return (
		message.includes('failed to fetch')
		|| message.includes('networkerror')
		|| message.includes('network error')
		|| message.includes('load failed') // Safari's "Failed to fetch"
		|| message.includes('cors')
		|| message.includes('cross-origin')
		|| message.includes('could not be reached from the browser') // wallet core
		|| message.includes('unreachablefrombrowser')
		|| message.includes('the fetch failed') // wallet core transport error
	);
}

const OIDFlowTransportContext = createContext<OIDFlowTransportContextValue | null>(null);

interface OIDFlowTransportProviderProps {
	children: React.ReactNode;
}

/**
 * Provider component for the transport context
 */
export const OIDFlowTransportProvider: React.FC<OIDFlowTransportProviderProps> = ({
	children,
}) => {
	const { authTokens, isLoggedIn } = useContext(SessionContext);
	const httpClient = useHttpClient();

	// Tenant ID for multi-tenant routing (from URL path, more robust than sessionStorage)
	const tenantId = getTenantFromUrlPath() ?? 'default';

	// Resolve the backend access token (the WebSocket/relay auth credential) from
	// the AuthTokens manager exposed on the session api.
	const [authToken, setAuthToken] = useState<string | null>(null);
	// Whether the lookup above has finished, with or without a token. Until it
	// has, a null authToken means "not known yet", not "no WebSocket".
	const [authTokenSettled, setAuthTokenSettled] = useState(false);
	useEffect(() => {
		if (!isLoggedIn) {
			setAuthToken(null);
			setAuthTokenSettled(true);
			return;
		}

		let active = true;
		setAuthTokenSettled(false);
		(async () => {
			try {
				const token = await authTokens.ensureBackendToken();
				if (active) setAuthToken(token.raw);
			} catch {
				if (active) setAuthToken(null);
			} finally {
				if (active) setAuthTokenSettled(true);
			}
		})();
		return () => { active = false; };
	}, [authTokens, isLoggedIn]);

	const [isConnected, setIsConnected] = useState(false);
	const [wsTransport, setWsTransport] = useState<OIDFlowWebSocketTransport | null>(null);
	const [lastError, setLastError] = useState<Error | null>(null);

	// Fallback across the configured engine transports. The deployment lists
	// them in preference order (ENGINE_TRANSPORT_CANDIDATES); the first is the
	// default and the rest are fallbacks. activeTransportIndex points at the one
	// in use; advancing it tears down the current transport's effect and starts
	// the next. It only moves forward and stops at the last candidate.
	const [activeTransportIndex, setActiveTransportIndex] = useState(0);
	const activeEngineTransport: EngineTransportType | null =
		ENGINE_TRANSPORT_CANDIDATES[activeTransportIndex] ?? null;
	const hasNextTransport = activeTransportIndex + 1 < ENGINE_TRANSPORT_CANDIDATES.length;

	// Read synchronously by fallbackToNextTransport, whose caller needs the
	// return value before React has applied (and re-rendered from) the setState.
	const activeTransportIndexRef = useRef(activeTransportIndex);
	activeTransportIndexRef.current = activeTransportIndex;

	const fallbackToNextTransport = useCallback((): boolean => {
		const i = activeTransportIndexRef.current;
		if (i + 1 >= ENGINE_TRANSPORT_CANDIDATES.length) return false;
		logger.warn(
			`Transport ${ENGINE_TRANSPORT_CANDIDATES[i]} failed; falling back to ${ENGINE_TRANSPORT_CANDIDATES[i + 1]}`,
		);
		activeTransportIndexRef.current = i + 1; // keep the ref ahead of the render
		setActiveTransportIndex(i + 1);
		return true;
	}, []);

	// Engine capabilities state
	const [capabilitiesLoaded, setCapabilitiesLoaded] = useState(false);
	const [engineCapabilities, setEngineCapabilities] = useState<string[]>([]);
	const [wsCapabilityAvailable, setWsCapabilityAvailable] = useState(false);

	const [pendingTransports, setPendingTransports] = useState<Set<OIDFlowTransportType>>(new Set());

	const transportReady = useMemo(() => {
		// 1. Wait for engine capabilities
		if (!capabilitiesLoaded) return false;
		// 2. Wait for any transport mid-connection
		if (pendingTransports.size > 0) return false;
		// 3. If WebSocket is possible, wait for the backend token that
		//    authenticates it. Without this, a page load (e.g. the credential
		//    offer callback) reports ready before the token resolves, and the
		//    flow starts with no transport at all.
		//    The wallet core (core_local, core_remote) does not wait for it: it
		//    asks for a fresh token on every request it makes.
		const wsPossible = activeEngineTransport === 'websocket' && wsCapabilityAvailable;
		if (wsPossible && !authTokenSettled) return false;
		// 4. If the engine transport is expected, wait for it to connect or fail.
		//    The wallet core is expected whenever the user is logged in.
		const coreExpected = (activeEngineTransport === 'core_local' || activeEngineTransport === 'core_remote') && isLoggedIn;
		const engineExpected = coreExpected || (wsPossible && !!authToken);
		if (engineExpected && !isConnected && !lastError) return false;
		return true;
		}, [capabilitiesLoaded, pendingTransports, wsCapabilityAvailable, authToken, authTokenSettled, isConnected, lastError, isLoggedIn, activeEngineTransport]);

	const trustEvaluators = useMemo((): TrustEvaluators => {
		const evaluateIssuerTrust = createIssuerTrustEvaluator({
			httpClient: httpClient,
			backendUrl: BACKEND_URL,
			getAuthToken: () => authToken ?? '',
			tenantId,
		});

		const evaluateVerifierTrust = createVerifierTrustEvaluator({
			httpClient: httpClient,
			backendUrl: BACKEND_URL,
			getAuthToken: () => authToken ?? '',
			tenantId,
		});

		return {
		evaluateIssuerTrust,
		evaluateVerifierTrust,
		};
	}, [tenantId, authToken, httpClient]);

	// Fetch engine capabilities on mount (and when the active transport changes)
	useEffect(() => {
		// The wallet core in the browser has no remote engine to ask.
		if (activeEngineTransport === 'core_local') {
			setCapabilitiesLoaded(true);
			return;
		}

		let cancelled = false;
		// On a fallback to a remote engine, re-ask before flows resume.
		setCapabilitiesLoaded(false);

		async function fetchCapabilities() {
			try {
				const caps = await getEngineCapabilities();
				if (cancelled) return;

				setEngineCapabilities(caps);
				setWsCapabilityAvailable(caps.includes(Capabilities.WEBSOCKET));
				setCapabilitiesLoaded(true);
			} catch (error) {
				logger.warn('Failed to fetch engine capabilities:', error);
				if (!cancelled) {
					setCapabilitiesLoaded(true);
					setWsCapabilityAvailable(false);
				}
			}
		}

		fetchCapabilities();

		return () => {
			cancelled = true;
		};
	}, [activeEngineTransport]);

	// Determine which transports are available based on config AND capabilities
	const availableTransports = useMemo(() => {
		const available: OIDFlowTransportType[] = [];

		if (HTTP_PROXY_TRANSPORT_ALLOWED) {
			throw new OIDFlowError({
				code: 'DISCONTINUED_HTTP_PROXY_FLOW',
				message: 'HTTP proxy transport flow is discontinued. Please use WebSocket transport instead.',
			});
		}

		// The engine transport currently active (the first candidate, or a
		// fallback); websocket also needs the engine's capability.
		if (activeEngineTransport === 'core_local' || activeEngineTransport === 'core_remote') {
			available.push(activeEngineTransport);
		} else if (activeEngineTransport === 'websocket' && wsCapabilityAvailable) {
			available.push('websocket');
		}
		if (DIRECT_TRANSPORT_ALLOWED) available.push('direct');

		return available;
	}, [wsCapabilityAvailable, activeEngineTransport]);

	// Create HTTP proxy transport only if allowed
	const httpTransport = useMemo(() => {
		if (!HTTP_PROXY_TRANSPORT_ALLOWED) return null;

		throw new OIDFlowError({
			code: 'DISCONTINUED_HTTP_PROXY_FLOW',
			message: 'HTTP proxy transport flow is discontinued. Please use WebSocket transport instead.',
		});
	}, []);

	// The wallet core in the browser (core_local): issuance and presentation: issuance and presentation
	// run in the page. Created once per login and tenant, and torn down on
	// logout, so no engine session, flow or key outlives the user's session.
	// Not gated on the token lookup above: it asks for a fresh token on every
	// request, so a token request that fails once (a 401 while the session is
	// still being restored, on a page opened from an offer link) does not leave
	// the wallet without a transport, and a token refresh does not rebuild it
	// (and fail a flow in progress).
	const wscd = useWscdManagerClient();
	const wscdRef = useRef(wscd);
	wscdRef.current = wscd;

	// siros-wallet-core's engine server (core_remote with WMP_ENGINE
	// siros-wallet-core) runs the same engine core on the backend: the same
	// transport drives it, with the engine reached over WMP instead of loaded
	// into the page.
	useEffect(() => {
		const remoteCore = activeEngineTransport === 'core_remote' && WMP_ENGINE === 'siros-wallet-core' && !!WMP_URL;
		if (activeEngineTransport !== 'core_local' && !remoteCore) return;
		const transportType = remoteCore ? 'core_remote' : 'core_local';
		if (!isLoggedIn) {
			setWsTransport(null);
			setIsConnected(false);
			return;
		}

		let cancelled = false;
		const getAuthToken = async () => (await authTokens.ensureBackendToken()).raw;
		const remote = remoteCore
			? {
				remoteEngine: true,
				engineFactory: createRemoteEngineFactory({
					rpcUrl: WMP_URL!,
					getToken: getAuthToken,
					onUnauthorized: () => authTokens.registerBackendTokenRejection(),
					requestTimeoutMs: WMP_REQUEST_TIMEOUT_MS,
				}),
			}
			: {};
		const transport = new OIDFlowWasmTransport({
			backendUrl: BACKEND_URL,
			tenantId,
			getAuthToken,
			trustEvaluators: {
				evaluateIssuerTrust: createIssuerTrustEvaluator({ httpClient, backendUrl: BACKEND_URL, getAuthToken, tenantId }),
				evaluateVerifierTrust: createVerifierTrustEvaluator({ httpClient, backendUrl: BACKEND_URL, getAuthToken, tenantId }),
			},
			getWscd: () => wscdRef.current,
			getRegisteredClientId: createRegisteredClientIdLookup({ backendUrl: BACKEND_URL, tenantId, getAuthToken }),
			...remote,
		});
		setWsTransport(transport);
		setPendingTransports(prev => new Set(prev).add(transportType));

		(async () => {
			try {
				await transport.connect();
				if (cancelled) return;
				setIsConnected(true);
				setLastError(null);
			} catch (error) {
				if (cancelled) return;
				logger.error(remoteCore ? 'Wallet core on the backend failed to start:' : 'In-browser engine failed to start:', error);
				setIsConnected(false);
				// Try the next configured transport before surfacing the failure;
				// only the last candidate's failure reaches the user.
				if (hasNextTransport) {
					setLastError(null);
					fallbackToNextTransport();
				} else {
					setLastError(error instanceof Error ? error : new Error('In-browser engine failed to start'));
				}
			} finally {
				if (!cancelled) {
					setPendingTransports(prev => {
						const next = new Set(prev);
						next.delete(transportType);
						return next;
					});
				}
			}
		})();

		return () => {
			cancelled = true;
			transport.disconnect();
			setPendingTransports(prev => {
				const next = new Set(prev);
				next.delete(transportType);
				return next;
			});
		};
	}, [tenantId, authTokens, httpClient, isLoggedIn, activeEngineTransport, hasNextTransport, fallbackToNextTransport]);

	// The wallet core on the backend (core_remote): the flows run on its WMP
	// bridge (HTTP+SSE at WMP_URL), in the same transport slot. It needs
	// neither the WebSocket URL nor the WebSocket capability.
	// Created once per login and tenant, like the in-browser engine: its client
	// asks for a fresh token on every request and refreshes it after a 401, so
	// a token refresh neither rebuilds the transport nor ends a flow in progress.
	useEffect(() => {
		if (activeEngineTransport !== 'core_remote' || WMP_ENGINE !== 'go-wallet-backend' || !WMP_URL) return;
		if (!isLoggedIn) {
			setWsTransport(null);
			setIsConnected(false);
			return;
		}

		let cancelled = false;
		const getAuthToken = async () => (await authTokens.ensureBackendToken()).raw;
		// The WebSocket URL is only the base class's; its socket is never opened.
		const wmp = new OIDFlowWmpTransport(WMP_URL, WS_URL ?? '', '', tenantId, {
			evaluateIssuerTrust: createIssuerTrustEvaluator({ httpClient, backendUrl: BACKEND_URL, getAuthToken, tenantId }),
			evaluateVerifierTrust: createVerifierTrustEvaluator({ httpClient, backendUrl: BACKEND_URL, getAuthToken, tenantId }),
		}, {
			getAuthToken,
			onAuthRejected: () => authTokens.registerBackendTokenRejection(),
		});
		setWsTransport(wmp);
		setPendingTransports(prev => new Set(prev).add('core_remote'));

		const connectTimeout = setTimeout(() => {
			if (cancelled) return;
			cancelled = true;
			logger.warn('WMP connection timed out');
			wmp.disconnect();
			setIsConnected(false);
			if (hasNextTransport) {
				setLastError(null);
				fallbackToNextTransport();
			} else {
				setLastError(new Error('WMP connection timed out'));
			}
			setPendingTransports(prev => {
				const next = new Set(prev);
				next.delete('core_remote');
				return next;
			});
		}, TRANSPORT_CONNECT_TIMEOUT);

		(async () => {
			try {
				await wmp.connect();
				if (cancelled) return;
				setIsConnected(true);
				setLastError(null);
			} catch (error) {
				if (cancelled) return;
				logger.error('WMP connection failed:', error);
				setIsConnected(false);
				if (hasNextTransport) {
					setLastError(null);
					fallbackToNextTransport();
				} else {
					setLastError(error instanceof Error ? error : new Error('WMP connection failed'));
				}
			} finally {
				if (!cancelled) {
					clearTimeout(connectTimeout);
					setPendingTransports(prev => {
						const next = new Set(prev);
						next.delete('core_remote');
						return next;
					});
				}
			}
		})();

		const unsubscribeError = wmp.onError((error) => {
			logger.error('WMP error:', error);
			setIsConnected(false);
			setLastError(error);
		});

		return () => {
			cancelled = true;
			clearTimeout(connectTimeout);
			unsubscribeError();
			wmp.disconnect();
			setPendingTransports(prev => {
				const next = new Set(prev);
				next.delete('core_remote');
				return next;
			});
		};
	}, [isLoggedIn, tenantId, authTokens, httpClient, activeEngineTransport, hasNextTransport, fallbackToNextTransport]);

	// Create and manage WebSocket transport (only if capability is available)
	useEffect(() => {
		if (activeEngineTransport !== 'websocket') return;
		if (!capabilitiesLoaded) return;
		if (!WEBSOCKET_TRANSPORT_ALLOWED || !wsCapabilityAvailable || !WS_URL || !authToken) {
			setWsTransport(null);
			setIsConnected(false);
			return;
		}

		let cancelled = false;
		const ws = new OIDFlowWebSocketTransport(WS_URL, authToken, tenantId, trustEvaluators);
		setWsTransport(ws);

		// Mark this transport as pending connection
		setPendingTransports(prev => new Set(prev).add('websocket'));

		const connectTimeout = setTimeout(() => {
			if (cancelled) return;
			cancelled = true;

			logger.warn('WebSocket connection timed out');
			ws.disconnect();

			setIsConnected(false);
			if (hasNextTransport) {
				setLastError(null);
				fallbackToNextTransport();
			} else {
				setLastError(new Error('WebSocket connection timed out'));
			}

			setPendingTransports(prev => {
				const next = new Set(prev);
				next.delete('websocket');
				return next;
			});
		}, TRANSPORT_CONNECT_TIMEOUT);

		(async () => {
			try {
				await ws.connect();

				if (cancelled) return;
				clearTimeout(connectTimeout);
				setIsConnected(true);
				setLastError(null);
			} catch (error) {
				if (cancelled) return;
				clearTimeout(connectTimeout);
				logger.error('WebSocket connection failed:', error);
				setIsConnected(false);
				if (hasNextTransport) {
					setLastError(null);
					fallbackToNextTransport();
				} else {
					setLastError(error instanceof Error ? error : new Error('WebSocket connection failed'));
				}
			} finally {
				if (cancelled) return;
				clearTimeout(connectTimeout);
				setPendingTransports(prev => {
					const next = new Set(prev);
					next.delete('websocket');
					return next;
				});
			}
		})();

		const unsubscribeError = ws.onError(async (error) => {
			logger.error('WebSocket error:', error);
			setIsConnected(false);
			setLastError(error);

			if (error instanceof OIDFlowError && error.code === 'AUTH_FAILED') {
				const shouldRetry = authTokens.registerBackendTokenRejection();
				if (!shouldRetry) {
					logger.error('Engine auth still failing after refresh; giving up (global handler notified)');
					return;
				}

				const fresh = await authTokens.ensureBackendToken();
				setAuthToken(fresh.raw);
			}
		});

		return () => {
			cancelled = true;
			clearTimeout(connectTimeout);
			unsubscribeError();
			ws.disconnect();
			// Clean up pending state for this transport on unmount/re-run
			setPendingTransports(prev => {
				const next = new Set(prev);
				next.delete('websocket');
				return next;
			});
		};
	}, [authToken, tenantId, capabilitiesLoaded, wsCapabilityAvailable, trustEvaluators, authTokens, activeEngineTransport, hasNextTransport, fallbackToNextTransport]);

	// Update auth token and tenant ID on WebSocket when they change
	useEffect(() => {
		if (wsTransport && authToken) {
			wsTransport.updateAuthToken(authToken, tenantId);
		}
	}, [wsTransport, authToken, tenantId]);

	// Mobile WebViews can background the app during external redirects, causing
	// WebSocket disconnects. Reconnect when page becomes visible or network returns.
	useEffect(() => {
		if (!wsTransport || !authToken) return;

		let cancelled = false;

		const attemptReconnect = async () => {
			if (wsTransport.isConnected()) {
				logger.debug('WebSocket reconnect skipped: already connected');
				return;
			}

			logger.debug('WebSocket reconnect triggered by app foreground/online', {
				online: typeof navigator !== 'undefined' ? navigator.onLine : undefined,
				visibilityState: typeof document !== 'undefined' ? document.visibilityState : 'unknown',
				tenantId,
				hasAuthToken: !!authToken,
			});

			// Reset the retry counter so the transport gets a fresh backoff budget after
			// the automatic 5 retries were already exhausted while the network was down.
			wsTransport.resetReconnectAttempts();
			try {
				await wsTransport.connect();
				if (cancelled) return;
				setIsConnected(true);
				setLastError(null);
			} catch (error) {
				if (cancelled) return;
				logger.warn('WebSocket foreground/online reconnect failed:', error);
				setIsConnected(false);
				setLastError(error instanceof Error ? error : new Error('WebSocket reconnect failed'));
			}
		};

		const onVisibilityChange = () => {
			logger.debug('visibilitychange event observed for WebSocket reconnect', {
				visibilityState: document.visibilityState,
				online: typeof navigator !== 'undefined' ? navigator.onLine : undefined,
			});
			if (document.visibilityState === 'visible') {
				void attemptReconnect();
			}
		};

		const onOnline = () => {
			logger.debug('Online event observed for WebSocket reconnect');
			void attemptReconnect();
		};

		document.addEventListener('visibilitychange', onVisibilityChange);
		window.addEventListener('online', onOnline);

		return () => {
			cancelled = true;
			document.removeEventListener('visibilitychange', onVisibilityChange);
			window.removeEventListener('online', onOnline);
		};
	}, [wsTransport, authToken, tenantId]);

	// Select active transport based on preference order and availability
	const { transport, transportType } = useMemo(() => {
		// Follow TRANSPORT_PREFERENCE order
		for (const pref of TRANSPORT_PREFERENCE) {
			if (!availableTransports.includes(pref)) continue;

			switch (pref) {
				case 'websocket':
				case 'core_local':
				case 'core_remote':
					// The engine slot holds the one transport currently active.
					if (pref === activeEngineTransport && wsTransport && isConnected) {
						return { transport: wsTransport, transportType: pref };
					}
					break;
				case 'http_proxy':
					if (httpTransport) {
						return { transport: httpTransport, transportType: 'http_proxy' as const };
					}
					break;
				case 'direct':
					// Direct transport not yet implemented
					// Will be added when ecosystem supports CORS
					break;
			}
		}

		// No transport available
		return { transport: nullOIDFlowTransport, transportType: 'none' as const };
	}, [availableTransports, wsTransport, isConnected, httpTransport, activeEngineTransport]);

	// --- Flow-level fallback (runOnEngineWithFallback) ---------------------
	// The async runner below spans renders, so it reads live values from refs
	// rather than the closed-over state of the render that started it.
	const transportRef = useRef(transport);
	transportRef.current = transport;
	const transportReadyRef = useRef(transportReady);
	transportReadyRef.current = transportReady;
	const hasNextTransportRef = useRef(hasNextTransport);
	hasNextTransportRef.current = hasNextTransport;

	// Resolvers waiting for a connected transport after a fallback, flushed by
	// the effect below once selection settles on a usable, connected transport.
	const readyWaitersRef = useRef<Array<() => void>>([]);
	const transportIsReady = transportReady && transport !== nullOIDFlowTransport;
	useEffect(() => {
		if (!transportIsReady) return;
		const waiters = readyWaitersRef.current;
		readyWaitersRef.current = [];
		for (const resolve of waiters) resolve();
	}, [transportIsReady]);

	const waitForReadyTransport = useCallback((): Promise<void> => {
		if (transportReadyRef.current && transportRef.current !== nullOIDFlowTransport) {
			return Promise.resolve();
		}
		return new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => {
				readyWaitersRef.current = readyWaitersRef.current.filter(w => w !== onReady);
				reject(new Error('Fallback transport did not become ready in time'));
			}, FALLBACK_READY_TIMEOUT);
			const onReady = () => {
				clearTimeout(timer);
				resolve();
			};
			readyWaitersRef.current.push(onReady);
		});
	}, []);

	const runOnEngineWithFallback = useCallback(async <T,>(
		op: (t: IOIDFlowTransport) => Promise<T>,
	): Promise<T> => {
		for (;;) {
			await waitForReadyTransport();
			try {
				return await op(transportRef.current);
			} catch (err) {
				if (!isTransportFallbackError(err) || !hasNextTransportRef.current) throw err;
				logger.warn('Flow failed on the active transport; trying the next one', err);
				if (!fallbackToNextTransport()) throw err;
				// Give React a tick to commit the new transport before retrying,
				// so op runs on it rather than the one that just failed.
				await Promise.resolve();
				// Loop: wait for the next transport to connect, then replay op.
			}
		}
	}, [waitForReadyTransport, fallbackToNextTransport]);

	// Reconnect function for WebSocket
	const reconnect = useCallback(async () => {
		if (wsTransport) {
			try {
				await wsTransport.connect();
				setIsConnected(true);
				setLastError(null);
			} catch (error) {
				setLastError(error instanceof Error ? error : new Error('Reconnection failed'));
				throw error;
			}
		}
	}, [wsTransport]);

	const clearError = useCallback(() => {
		setLastError(null);
	}, []);

	// Register sign handler on WebSocket transport
	const registerSignHandler = useCallback((handler: SignRequestHandler): (() => void) => {
		if (wsTransport) {
			return wsTransport.onSignRequest(handler);
		}
		// Return no-op unsubscribe if no WebSocket transport
		return () => {};
	}, [wsTransport]);

	// Register match handler on WebSocket transport for client-side credential matching
	const registerMatchHandler = useCallback((handler: MatchRequestHandler): (() => void) => {
		if (wsTransport) {
			return wsTransport.onMatchRequest(handler);
		}
		// Return no-op unsubscribe if no WebSocket transport
		return () => {};
	}, [wsTransport]);

	const value = useMemo(() => ({
		transport,
		transportType,
		isConnected: isEngineTransport(transportType) ? isConnected : transportType === 'http_proxy',
		reconnect,
		availableTransports,
		lastError,
		clearError,
		capabilitiesLoaded,
		engineCapabilities,
		registerSignHandler,
		registerMatchHandler,
		transportReady,
		trustEvaluators,
		engineTransport: activeEngineTransport,
		fallbackToNextTransport,
		runOnEngineWithFallback,
		// We started on the in-browser engine and have since moved to a backend
		// transport, so credential data now leaves the browser.
		usingBackendFallback: ENGINE_TRANSPORT_CANDIDATES[0] === 'core_local' && activeTransportIndex > 0,
	}), [transport, transportType, isConnected, reconnect, availableTransports, lastError, clearError, capabilitiesLoaded, engineCapabilities, registerSignHandler, registerMatchHandler, transportReady, trustEvaluators, activeEngineTransport, fallbackToNextTransport, runOnEngineWithFallback, activeTransportIndex]);

	return (
		<OIDFlowTransportContext.Provider value={value}>
			{children}
		</OIDFlowTransportContext.Provider>
	);
};

/**
 * Hook to access the flow transport
 *
 * @throws Error if used outside OIDFlowTransportProvider or no transport is configured
 */
export const useOIDFlowTransport = (): OIDFlowTransportContextValue => {
	const context = useContext(OIDFlowTransportContext);

	if (!context) {
		throw new Error('useOIDFlowTransport must be used within OIDFlowTransportProvider');
	}

	return context;
};

/**
 * Hook to access the flow transport with optional error handling
 * Does not throw if no transport is available
 */
export const useOIDFlowTransportSafe = (): OIDFlowTransportContextValue | null => {
	return useContext(OIDFlowTransportContext);
};

export default OIDFlowTransportContext;
