import { type ClientMetaConfig } from '../config';
import type { OIDFlowTransportType } from '@/lib/openid-flow/types/OIDFlowTypes';
export type DidKeyVersion = "p256-pub" | "jwk_jcs-pub";
export type LogLevel = "error" | "info" | "warn" | "debug";

type Config = ClientMetaConfig & Record<string, string | undefined>;

const config: Config = {};

(function () {
	if (typeof window === 'undefined') {
		console.warn('Config injection is only supported in a browser environment.');
		return;
	}

	const metaTag = document.querySelector('meta[name="www:config"]');
	if (metaTag) {
		try {
			const content = metaTag.getAttribute('content');
			if (content) {
				Object.assign(config, JSON.parse(content));
			}
		} catch (error) {
			console.error('Failed to parse config from meta tag:', error);
		}
	}
})();
export const MODE = import.meta.env.MODE as 'development' | 'production' || 'production';
export const APP_VERSION = import.meta.env.VITE_APP_VERSION;
export const BASE_PATH = config.base_path || '/';
export const BACKEND_URL = config.wallet_backend_url;
export const DID_KEY_VERSION: DidKeyVersion = config.did_key_version as DidKeyVersion;
export const LOG_LEVEL: LogLevel = (config.log_level as LogLevel) || 'info';

/**
 * Engine URL for WebSocket transport (wallet engine service).
 * In split deployments, this points to the engine service.
 * Defaults to BACKEND_URL for monolithic deployments.
 */
export const ENGINE_URL = config.wallet_engine_url || BACKEND_URL;

/**
 * WebSocket endpoint URL derived from ENGINE_URL.
 * Converts http(s):// to ws(s):// and appends /api/v2/wallet.
 * Can be overridden with ws_url for custom configurations.
 */
export const WS_URL = config.ws_url || (ENGINE_URL
	? (() => {
		try {
			const url = new URL('/api/v2/wallet', ENGINE_URL);
			if (url.protocol === 'http:') {
				url.protocol = 'ws:';
			} else if (url.protocol === 'https:') {
				url.protocol = 'wss:';
			}
			return url.toString();
		} catch {
			return undefined;
		}
	})()
	: undefined);

export const MULTI_LANGUAGE_DISPLAY: boolean = config.multi_language_display ? JSON.parse(config.multi_language_display) : false;
export const I18N_WALLET_NAME_OVERRIDE: string | undefined = config.i18n_wallet_name_override;
export const INACTIVE_LOGOUT_MILLIS = (config.inactive_logout_seconds ? parseInt(config.inactive_logout_seconds, 10) : 60 * 15) * 1000
export const WEBAUTHN_RPID = config.webauthn_rpid ?? "localhost";
export const OPENID4VP_SAN_DNS_CHECK = config.openid4vp_san_dns_check ? config.openid4vp_san_dns_check === 'true' : false;
export const OPENID4VP_SAN_DNS_CHECK_SSL_CERTS = config.openid4vp_san_dns_check_ssl_certs ? config.openid4vp_san_dns_check_ssl_certs === 'true' : false;

/**
 * Delegate trust evaluation to the backend's AuthZEN proxy.
 *
 * When true (default, recommended): Trust evaluation is performed by the backend's
 * AuthZEN proxy service before credentials are issued or presented. This is the
 * secure production mode.
 *
 * When false (legacy, development only): Trust evaluation uses local certificate
 * pinning against trustedCertificates. This mode is only permitted in development
 * builds and requires explicit configuration. Using this in production is a
 * security vulnerability.
 *
 * @security Setting this to false in production will cause the app to fail
 *           with an error. For production deployments, always use the default (true).
 */
export const DELEGATE_TRUST_TO_BACKEND: boolean = (() => {
	const configValue = config.delegate_trust_to_backend;

	// Default is true (secure mode - delegate to backend)
	if (configValue === undefined || configValue === '') {
		return true;
	}

	const wantsLocalTrustValidation = configValue !== 'true';

	if (wantsLocalTrustValidation) {
		// Only allow disabling backend trust delegation in development mode
		if (MODE !== 'development') {
			console.error(
				'[SECURITY] DELEGATE_TRUST_TO_BACKEND=false is only allowed in development mode. ' +
				'Production builds must use backend trust evaluation via AuthZEN. ' +
				'Forcing DELEGATE_TRUST_TO_BACKEND=true.'
			);
			return true;
		}
		console.warn(
			'[SECURITY WARNING] DELEGATE_TRUST_TO_BACKEND=false: Using local certificate validation. ' +
			'This bypasses AuthZEN trust evaluation and should NEVER be used in production.'
		);
		return false;
	}

	return true;
})();

export const OPENID4VCI_REDIRECT_URI = config.openid4vci_redirect_uri ?  config.openid4vci_redirect_uri : "http://localhost:3000/";
export const CLOCK_TOLERANCE = config.clock_tolerance && !isNaN(parseInt(config.clock_tolerance)) ? parseInt(config.clock_tolerance) : 60;
export const STATIC_PUBLIC_URL = config.static_public_url || 'https://demo.wwwallet.org';
export const STATIC_NAME = config.static_name || 'SIROS ID (dev)';

/**
 * When true, deleting a credential does NOT remove associated presentation
 * history records.  Default is false (deletion is the default behaviour);
 * set preserve_presentation_history=true in the deployment config to opt in
 * to keeping history.
 */
export const PRESERVE_PRESENTATION_HISTORY: boolean = config.preserve_presentation_history === 'true';

/**
 * Shows the "Scan Physical ID" entry point on the Add Credentials page
 * (only ever reachable when the native wrapper bridge is present regardless).
 * Defaults to true to match the feature's existing behavior; tenants that
 * don't want it offered can opt out via SCAN_PHYSICAL_ID_ENABLED=false.
 */
export const SCAN_PHYSICAL_ID_ENABLED: boolean = config.scan_physical_id_enabled !== 'false';
export const FACETEC_API_URL: string | undefined = config.facetec_api_url;
export const OPENID4VCI_PROOF_TYPE_PRECEDENCE = config.openid4vci_proof_type_precedence || 'jwt';
export const FOLD_EVENT_HISTORY_AFTER_SECONDS = config.fold_event_history_after_seconds && !isNaN(parseInt(config.fold_event_history_after_seconds)) ? parseInt(config.fold_event_history_after_seconds) : 2592000; // 30 days
export const DISPLAY_ISSUANCE_WARNINGS: boolean = config.display_issuance_warnings ? JSON.parse(config.display_issuance_warnings) : false;
export const OPENID4VCI_MAX_ACCEPTED_BATCH_SIZE: number = config.openid4vci_max_accepted_batch_size && !isNaN(parseInt(config.openid4vci_max_accepted_batch_size)) ? parseInt(config.openid4vci_max_accepted_batch_size) : 10;
export const OPENID4VCI_TRANSACTION_ID_POLLING_INTERVAL_IN_SECONDS = config.openid4vci_transaction_id_polling_interval_in_seconds && !isNaN(parseInt(config.openid4vci_transaction_id_polling_interval_in_seconds)) ? parseInt(config.openid4vci_transaction_id_polling_interval_in_seconds) : 200;
export const OPENID4VCI_TRANSACTION_ID_LIFETIME_IN_SECONDS = config.openid4vci_transaction_id_lifetime_in_seconds && !isNaN(parseInt(config.openid4vci_transaction_id_lifetime_in_seconds)) ? parseInt(config.openid4vci_transaction_id_lifetime_in_seconds) : 2592000;
export const OHTTP_KEY_CONFIG = config.ohttp_key_config;
export const OHTTP_RELAY = config.ohttp_relay;
export const VCT_REGISTRY_URL: string | undefined = config.vct_registry_url;
export const POLICY_LINKS = config.policy_links;
export const SHOW_PWA_INSTALL_PROMPT = config.show_pwa_install_prompt === 'true';
export const WALLET_COMPANION_INTEGRATION = config.wallet_companion_integration === 'true';
export const POWERED_BY = config.powered_by;

/**
 * When true, the wallet answers go-wallet-backend's `request_attestation`
 * sign request during an OID4VCI flow with a Wallet Instance Attestation
 * (WIA) + PoP, which the engine forwards to the credential issuer's
 * authorization server as OAuth-Client-Attestation / -PoP headers on the
 * PAR/token request. Defaults to false — opt-in until an issuer actually
 * requires or benefits from it.
 *
 * Tier 3 (backend_attested, informative): best-effort, never blocks issuance.
 * See docs/WALLET_ATTESTATION.md for the flow, and
 * docs/WIA_SPEC_COMPLIANCE_PLAN.md for the known limitations (cnf ≠ DPoP key,
 * one PoP reused across PAR + token) and the plan to close them.
 */
export const WIA_ENABLED: boolean = config.wia_enabled === 'true';

// ===== Transport Configuration =====

/**
 * The transports a deployment can allow:
 * - websocket:   the remote engine over its WebSocket wire
 * - core_local:  the wallet core (siros-wallet-core) in the browser; issuers
 *                and verifiers are fetched straight from the page, so ones
 *                without CORS headers cannot be reached
 * - core_remote: the wallet core on the backend, over WMP (HTTP+SSE) at WMP_URL
 * - direct:      not yet implemented
 */
const KNOWN_TRANSPORTS: OIDFlowTransportType[] = ['websocket', 'core_local', 'core_remote', 'direct'];

function transportList(value: string): OIDFlowTransportType[] {
	return value
		.split(',')
		.map((t: string) => t.trim())
		.filter((t: string): t is OIDFlowTransportType => (KNOWN_TRANSPORTS as string[]).includes(t));
}

/**
 * Transport allow-list
 * Controls which transports are permitted
 * Default: websocket enabled for backwards compatibility; core_local and
 * core_remote are opt-in
 * 'direct' disabled by default (requires ecosystem CORS support)
 */
export const ALLOWED_TRANSPORTS: OIDFlowTransportType[] = transportList(config.allowed_transports || 'websocket');

/**
 * Transport preference order (first available wins)
 * Default prefers WebSocket over Direct
 */
export const TRANSPORT_PREFERENCE: OIDFlowTransportType[] = transportList(config.transport_preference || 'websocket,direct');

/**
 * The WMP endpoint of the core_remote transport (the engine's WMP bridge).
 * Defaults to the engine's rpc endpoint: ENGINE_URL + /api/v2/wallet/rpc.
 */
export const WMP_URL = config.wmp_url || (ENGINE_URL
	? (() => {
		try {
			const url = new URL('/api/v2/wallet/rpc', ENGINE_URL);
			if (url.protocol === 'ws:') url.protocol = 'http:';
			if (url.protocol === 'wss:') url.protocol = 'https:';
			return url.toString();
		} catch {
			return undefined;
		}
	})()
	: undefined);
/** Derived convenience checks */

export const HTTP_PROXY_TRANSPORT_ALLOWED = ALLOWED_TRANSPORTS.includes('http_proxy');
export const WEBSOCKET_TRANSPORT_ALLOWED = ALLOWED_TRANSPORTS.includes('websocket');
export const DIRECT_TRANSPORT_ALLOWED = ALLOWED_TRANSPORTS.includes('direct');

export type EngineTransportType = 'core_local' | 'core_remote' | 'websocket';

/**
 * The engine transports this deployment can run, in preference order: each of
 * core_local, core_remote and websocket that is allowed and has its endpoint.
 * The first is the default; the rest are fallbacks the context steps through
 * when the active one fails (see ENGINE_TRANSPORT_CANDIDATES).
 */
export function engineTransportCandidates(
	preference: OIDFlowTransportType[],
	allowed: OIDFlowTransportType[],
	endpoints: { wmpUrl?: string; wsUrl?: string },
): EngineTransportType[] {
	const usable = (t: OIDFlowTransportType): t is EngineTransportType =>
		allowed.includes(t) && (
			t === 'core_local'
			|| (t === 'core_remote' && !!endpoints.wmpUrl)
			|| (t === 'websocket' && !!endpoints.wsUrl)
		);
	return preference.filter(usable);
}

/**
 * The engine the flows run on: the first of core_local, core_remote and
 * websocket in the preference order that is allowed and has its endpoint, or
 * null when none is.
 */
export function pickEngineTransport(
	preference: OIDFlowTransportType[],
	allowed: OIDFlowTransportType[],
	endpoints: { wmpUrl?: string; wsUrl?: string },
): EngineTransportType | null {
	return engineTransportCandidates(preference, allowed, endpoints)[0] ?? null;
}

/**
 * The engine behind WMP_URL, for core_remote:
 * - go-wallet-backend (default): go-wallet-backend's engine, at its WMP
 *   endpoint (ENGINE_URL + /api/v2/wallet/rpc)
 * - siros-wallet-core: siros-wallet-core's engine server, at its /wmp
 *   endpoint; the page answers its asks (keys, signatures, consent) as it
 *   answers the in-browser engine's
 */
export type WmpEngine = 'go-wallet-backend' | 'siros-wallet-core';
export const WMP_ENGINE: WmpEngine = config.wmp_engine?.trim() === 'siros-wallet-core' ? 'siros-wallet-core' : 'go-wallet-backend';

/**
 * The engine transports this deployment can run, in preference order. The
 * context starts the first and falls back to the next when one fails.
 */
export const ENGINE_TRANSPORT_CANDIDATES = engineTransportCandidates(TRANSPORT_PREFERENCE, ALLOWED_TRANSPORTS, { wmpUrl: WMP_URL, wsUrl: WS_URL });

/** The engine transport this deployment starts by default (the first candidate). */
export const ENGINE_TRANSPORT = ENGINE_TRANSPORT_CANDIDATES[0] ?? null;
export const BRANDING = {
	LOGO_LIGHT: config.branding?.logo_light || '/logo_light.svg',
	LOGO_DARK: config.branding?.logo_dark || '/logo_dark.svg',
}


/**
 * A whole number of seconds from the runtime config, in milliseconds; or
 * undefined when unset, not a number, or not positive (the caller's default
 * then applies).
 */
export function secondsSettingToMs(value: string | undefined): number | undefined {
	if (!value || !/^\d+$/.test(value.trim())) return undefined;
	const seconds = parseInt(value, 10);
	return seconds > 0 ? seconds * 1000 : undefined;
}

/**
 * Timing settings of the engine transports (in-browser and WMP). Unset, each
 * transport keeps its own default.
 * - ENGINE_STEP_TIMEOUT_IN_SECONDS: how long one step of a flow may take
 *   (waiting for the PIN, the user's consent, or a slow issuer or verifier).
 *   Defaults: 180 (in-browser engine), 120 (WMP).
 * - ENGINE_PENDING_FLOW_MAX_AGE_IN_SECONDS: how long an issuance waiting on the
 *   issuer's login can still be resumed after the redirect. Default: 3600.
 * - OPENID4VCI_DEFERRED_MAX_WAIT_IN_SECONDS: the longest the wallet waits for a
 *   deferred credential. Default: 900.
 * - ENGINE_AUTHORIZATION_ANNOUNCE_TIMEOUT_IN_SECONDS (in-browser engine): when
 *   the engine asks the page to open the issuer's login, how long the page
 *   waits for the engine's authorization_required notification, which the
 *   engine sends asynchronously and may deliver just after the ask. An
 *   in-page delay, normally milliseconds. Default: 2.
 * - ENGINE_NO_MATCH_TIMEOUT_IN_SECONDS: when the wallet holds no credential
 *   matching a presentation request and declines it, how long the page waits
 *   for the engine to end the flow before giving up on it. Default: 10.
 * - WMP_REQUEST_TIMEOUT_IN_SECONDS (WMP): how long one request to the WMP
 *   endpoint may take before the wallet gives up on it. On go-wallet-backend
 *   the flow's own steps arrive on the event stream, so a request only waits
 *   for its acknowledgement. siros-wallet-core's engine server answers a flow
 *   start or action only once the flow waits, so those calls get a longer
 *   bound of their own (RemoteEngine). Default: 30.
 */
export const ENGINE_STEP_TIMEOUT_MS = secondsSettingToMs(config.engine_step_timeout_in_seconds);
export const ENGINE_PENDING_FLOW_MAX_AGE_MS = secondsSettingToMs(config.engine_pending_flow_max_age_in_seconds);
export const OPENID4VCI_DEFERRED_MAX_WAIT_MS = secondsSettingToMs(config.openid4vci_deferred_max_wait_in_seconds);
export const ENGINE_AUTHORIZATION_ANNOUNCE_TIMEOUT_MS = secondsSettingToMs(config.engine_authorization_announce_timeout_in_seconds);
export const ENGINE_NO_MATCH_TIMEOUT_MS = secondsSettingToMs(config.engine_no_match_timeout_in_seconds);
export const WMP_REQUEST_TIMEOUT_MS = secondsSettingToMs(config.wmp_request_timeout_in_seconds);
