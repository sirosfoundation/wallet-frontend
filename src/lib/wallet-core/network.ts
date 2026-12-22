// Copyright 2026 SIROS Foundation. BSD 2-Clause License.
import { createBrowserNetwork } from '@sirosfoundation/siros-wallet-core/browser.js';
import { createWmpPresentation } from '@sirosfoundation/siros-wallet-core/wmp.js';
import type { SessionOptions } from '@sirosfoundation/siros-wallet-core/session.js';
import type { SessionContextValue } from '@/context/SessionContext';
import {
	ALLOWED_TRANSPORTS, BACKEND_URL, DIRECT_TRANSPORT_ALLOWED, ENGINE_URL, MODE,
	OHTTP_RELAY, WALLET_ENGINE_MODE, WEBSOCKET_TRANSPORT_ALLOWED,
} from '@/config';
import { DEFAULT_TENANT_ID, getTenantFromUrlPath } from '@/lib/tenant';

export function walletNetwork(current: () => SessionContextValue):
	Pick<SessionOptions, 'network' | 'mode' | 'localAvailable' | 'createRemote'> {
	const tenant = getTenantFromUrlPath() ?? DEFAULT_TENANT_ID;
	function privateRoute() {
		const { keystore, obliviousKeyConfig } = current();
		const state = keystore.getCalculatedWalletState();
		if (!state) throw new Error('Wallet locked');
		return !!obliviousKeyConfig || state.settings.useOblivious === 'true';
	}
	const session = {
		tenant,
		async authorize() {
			const token = await current().authTokens.ensureBackendToken();
			if (!token.raw || !token.sub || token.tenantId !== tenant || token.isExpired()) {
				throw new Error('Wallet session unavailable');
			}
			return { authorization: 'Bearer ' + token.raw, principal: token.sub };
		},
		onUnauthorized: () => current().authTokens.registerBackendTokenRejection(),
	};
	return {
		mode: () => privateRoute() ? 'local' : WALLET_ENGINE_MODE,
		localAvailable() {
			if (privateRoute()) return !!(current().obliviousKeyConfig && OHTTP_RELAY);
			return WALLET_ENGINE_MODE === 'local' ? ALLOWED_TRANSPORTS.length > 0 : DIRECT_TRANSPORT_ALLOWED;
		},
		async createRemote(signal) {
			if (!ENGINE_URL || privateRoute()) return;
			return createWmpPresentation({
				...session, signal, url: ENGINE_URL,
				check() { if (privateRoute()) throw new Error('Wallet network changed'); },
			});
		},
		network: signal => createBrowserNetwork({
			...session, signal, url: BACKEND_URL, check: current,
			owner: current().keystore.getUserHandleB64u(), session: current().authTokens,
			direct: DIRECT_TRANSPORT_ALLOWED, proxy: WEBSOCKET_TRANSPORT_ALLOWED, allowHttp: MODE === 'development',
			oblivious() {
				if (!privateRoute()) return;
				const keys = current().obliviousKeyConfig;
				if (!keys || !OHTTP_RELAY) throw new Error('Oblivious transport unavailable');
				return {
					url: OHTTP_RELAY,
					async encrypt(request, transport) {
						const { encryptedHttpRequest } = await import('../utils/ohttpHelpers');
						return encryptedHttpRequest(OHTTP_RELAY, keys, request, transport);
					},
				};
			},
		}),
	};
}
