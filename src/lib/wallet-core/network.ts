// Copyright 2026 SIROS Foundation. BSD 2-Clause License.
import { createBrowserNetwork } from '@sirosfoundation/siros-wallet-core/browser.js';
import type { SessionContextValue } from '@/context/SessionContext';
import {
	BACKEND_URL, DIRECT_TRANSPORT_ALLOWED, MODE, OHTTP_RELAY, WEBSOCKET_TRANSPORT_ALLOWED,
} from '@/config';
import { DEFAULT_TENANT_ID, getTenantFromUrlPath } from '@/lib/tenant';

type Session = {
	authTokens: Pick<SessionContextValue['authTokens'], 'ensureBackendToken' | 'registerBackendTokenRejection'>;
	keystore: Pick<SessionContextValue['keystore'],
		'getCalculatedWalletState' | 'isOpen' | 'getUserHandleB64u' | 'getWalletSession'>;
	obliviousKeyConfig: SessionContextValue['obliviousKeyConfig'];
};

export type CurrentSession = () => Session;

export function requiresOblivious({ keystore, obliviousKeyConfig }: Session) {
	const state = keystore.getCalculatedWalletState();
	if (!state) throw new Error('Wallet locked');
	return !!obliviousKeyConfig || state.settings['useOblivious'] === 'true';
}

const currentTenant = () => getTenantFromUrlPath() ?? DEFAULT_TENANT_ID;

/** Capture identity once. Read tokens, settings and the committed state live. */
export function browserSession(current: CurrentSession, signal: AbortSignal) {
	const { keystore } = current();
	const owner = keystore.getUserHandleB64u();
	const unlock = keystore.getWalletSession();
	const tenant = currentTenant();

	function check() {
		const { keystore } = current();
		if (!owner || unlock == null || !keystore.isOpen() || currentTenant() !== tenant ||
			keystore.getUserHandleB64u() !== owner || keystore.getWalletSession() !== unlock) {
			throw new Error('Wallet session ended');
		}
	}

	return {
		tenant, owner, signal, check,
		async authorize() {
			const token = await current().authTokens.ensureBackendToken();
			if (!token.raw || !token.sub || token.tenantId !== tenant || token.isExpired()) {
				throw new Error('Wallet session unavailable');
			}
			return { authorization: 'Bearer ' + token.raw, principal: token.sub };
		},
		onUnauthorized: () => current().authTokens.registerBackendTokenRejection(),
	};
}

export function walletNetwork(current: CurrentSession, signal: AbortSignal) {
	return createBrowserNetwork({
		...browserSession(current, signal),
		session: current().authTokens,
		url: BACKEND_URL,
		direct: DIRECT_TRANSPORT_ALLOWED,
		proxy: WEBSOCKET_TRANSPORT_ALLOWED,
		allowHttp: MODE === 'development',
		oblivious() {
			const session = current();
			if (!requiresOblivious(session)) return;
			const keys = session.obliviousKeyConfig;
			if (!keys || !OHTTP_RELAY) throw new Error('Oblivious transport unavailable');
			return {
				url: OHTTP_RELAY,
				async encrypt(request, transport) {
					const { encryptedHttpRequest } = await import('../utils/ohttpHelpers');
					return encryptedHttpRequest(OHTTP_RELAY, keys, request, transport);
				},
			};
		},
	});
}
