/**
 * siros-wallet-core's engine server (engine-adapter-server) as a WasmEngine:
 * the same engine core as the in-browser module, run on the backend and
 * reached over WMP (HTTP POST + SSE). OIDFlowWasmTransport drives it exactly
 * as it drives the in-browser engine.
 *
 * The in-browser engine calls the host callbacks of its config directly. The
 * engine server asks over the wire instead: each ask arrives on the event
 * stream as a child flow, a `wmp.flow.start` notification whose flow_type
 * names the ask (sign, signing_key, dpop_proof, attestation, tx_code,
 * authorization, match, consent, presentation, ...), and whose params are the
 * same engine-ports types the in-browser engine hands its callbacks. The
 * answer is the client's `wmp.flow.complete` for the child flow (or its
 * `wmp.flow.error`, which the engine treats as a refusal). This file maps one
 * onto the other; every other notification goes to the config's
 * onNotification, as the in-browser engine's do.
 *
 * The engine fetches issuers and verifiers and evaluates trust itself, so the
 * config's fetch, pdp and kv are not used.
 */
import { logger } from '@/logger';
import { WmpClient, type WmpClientOptions, type WmpTokenProvider } from '../wmp/WmpClient';
import type { EngineHost, WasmEngine, WasmEngineConfig } from './WasmEngine';

/** The WMP error code of a failed flow (wmp-core's FLOW_ERROR). */
const ERR_FLOW_ERROR = -31006;
/** The WMP error code of an ask the wallet does not answer. */
const ERR_UNSUPPORTED_ASK = -32601;

/**
 * How long a flow start or action may take. The engine server answers them
 * once the flow waits (on the issuer's login, the user's choice, or its end),
 * and the asks on the way run meanwhile; its own longest ask bound is 5 minutes.
 */
const DEFAULT_FLOW_REQUEST_TIMEOUT_MS = 10 * 60_000;

export interface RemoteEngineOptions {
	/** The engine server's WMP endpoint (POST), e.g. https://wallet.example.org/wmp-engine/wmp. */
	rpcUrl: string;
	/** A fresh backend token for each request. */
	getToken: WmpTokenProvider;
	/** The backend refused the token: drop it, and say whether a fresh one may be tried. */
	onUnauthorized?: () => boolean | Promise<boolean>;
	/** How long one request other than a flow start or action may take. */
	requestTimeoutMs?: number;
	/** How long a flow start or action may take. Default: 10 minutes. */
	flowRequestTimeoutMs?: number;
	/** For tests. */
	fetchImpl?: typeof fetch;
}

/** One ask: the host callback that answers it, given the ask's params. */
type AskAnswer = (host: EngineHost, params: Record<string, unknown>) => Promise<unknown> | undefined;

const ASKS: Record<string, AskAnswer> = {
	sign: (host, p) => host.sign(p as never),
	signing_key: (host, p) => host.signingKey?.(p as never),
	dpop_proof: (host, p) => host.dpopProof?.(p as never),
	attestation: (host, p) => host.attestation?.(p as never),
	tx_code: (host, p) => host.txCode?.(p as never),
	// The ask completes once the wallet took the URL; the redirect resumes the
	// flow through wmp.flow.action.
	authorization: (host, p) => host.openAuthorization?.(p as never)?.then(() => ({})),
	match: (host, p) => host.match?.(p as never),
	consent: (host, p) => host.consent?.(p as never),
	presentation: (host, p) => host.vp?.(p as never),
	// response_encryption_key and decrypt_credential_response are not
	// answered: the engine then uses its own response key.
};

/** A factory for OIDFlowWasmTransport's engineFactory option. */
export function createRemoteEngineFactory(options: RemoteEngineOptions): (config: WasmEngineConfig) => Promise<WasmEngine> {
	return async (config) => createRemoteEngine(options, config);
}

export function createRemoteEngine(options: RemoteEngineOptions, config: WasmEngineConfig): WasmEngine {
	const clientOptions: WmpClientOptions = {
		onUnauthorized: options.onUnauthorized,
		requestTimeoutMs: options.requestTimeoutMs,
		fetchImpl: options.fetchImpl,
	};
	const wmp = new WmpClient(options.rpcUrl, options.getToken, clientOptions);
	const flowRequestTimeoutMs = options.flowRequestTimeoutMs ?? DEFAULT_FLOW_REQUEST_TIMEOUT_MS;

	const answerAsk = async (childId: string, askType: string, params: Record<string, unknown>): Promise<void> => {
		const ask = ASKS[askType];
		let result: unknown;
		try {
			const answer = ask?.(config.host, params);
			if (!answer) {
				await wmp.notify('wmp.flow.error', {
					wmp: wmp.meta(),
					flow_id: childId,
					code: ERR_UNSUPPORTED_ASK,
					message: `the wallet does not answer ${askType}`,
				});
				return;
			}
			result = await answer;
		} catch (err) {
			// A refusal or a failure: the engine falls back or fails the flow.
			logger.warn('[remote-engine] ask failed', askType, err instanceof Error ? err.message : String(err));
			await wmp.notify('wmp.flow.error', {
				wmp: wmp.meta(),
				flow_id: childId,
				code: ERR_FLOW_ERROR,
				message: `${askType} failed`,
			}).catch(() => {});
			return;
		}
		await wmp.notify('wmp.flow.complete', { wmp: wmp.meta(), flow_id: childId, result: result ?? {} });
	};

	wmp.onNotification((method, params) => {
		if (method === 'wmp.flow.start' && typeof params.flow_id === 'string' && typeof params.flow_type === 'string') {
			const askParams = (params.params ?? {}) as Record<string, unknown>;
			answerAsk(params.flow_id, params.flow_type, askParams)
				.catch((err) => logger.warn('[remote-engine] ask answer not delivered', params.flow_type, err instanceof Error ? err.message : String(err)));
			return;
		}
		// An ask the engine gave up on (its timeout): nothing to forward.
		if (method === 'wmp.flow.cancel') return;
		config.onNotification?.(JSON.stringify({ jsonrpc: '2.0', method, params }));
	});
	wmp.onStreamLost((err) => logger.warn('[remote-engine] event stream lost', err.message));

	return {
		async request(method: string, params: unknown): Promise<unknown> {
			const p = (params ?? {}) as Record<string, unknown>;
			switch (method) {
				case 'wmp.session.create':
					// Opens the event stream too: the asks and the flows' notifications
					// arrive on it, so no flow may start before it is up.
					await wmp.open((p.capabilities_offered ?? {}) as Record<string, unknown>);
					return { wmp: wmp.meta(), capabilities: wmp.capabilities() };
				case 'wmp.session.close':
					await wmp.close();
					return {};
				case 'wmp.flow.start':
				case 'wmp.flow.action':
					return wmp.call(method, p, { timeoutMs: flowRequestTimeoutMs });
				default:
					return wmp.call(method, p);
			}
		},
		free(): void {
			wmp.close().catch(() => {});
		},
	};
}
