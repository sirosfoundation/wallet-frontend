import { useContext, useMemo, useRef } from 'react';
import { BACKEND_URL, WEBSOCKET_TRANSPORT_ALLOWED, WS_URL } from '@/config';
import SessionContext from '@/context/SessionContext';
import { OIDFlowError } from '@/lib/openid-flow/errors';
import { OIDFlowWebSocketTransport } from '@/lib/openid-flow/transports/OIDFlowWebSocketTransport';
import { createIssuerTrustEvaluator } from '@/lib/services/TrustEvaluator';
import { DEFAULT_TENANT_ID, getTenantFromUrlPath } from '@/lib/tenant';
import { useHttpClient } from './useHttpClient';
import { useOIDFlowSignHandler } from './useOIDFlowSignHandler';

/** Open the socket only for an issuance or renewal. */
export function useIssuanceTransport() {
	const { authTokens, isLoggedIn, keystore, oidFlowClientAuthMaterialManager } = useContext(SessionContext);
	const tenantId = getTenantFromUrlPath() ?? DEFAULT_TENANT_ID;
	const httpClient = useHttpClient();
	const { handleSignRequest } = useOIDFlowSignHandler();
	// Key generation replaces the keystore object without ending the unlock.
	const latest = useRef({ keystore, handleSignRequest });
	latest.current = { keystore, handleSignRequest };
	const epoch = keystore.getWalletSession();

	return useMemo(() => {
		let socket: OIDFlowWebSocketTransport | undefined;
		let generation = 0;
		const active = () => latest.current.keystore.getWalletSession() === epoch &&
			(getTenantFromUrlPath() ?? DEFAULT_TENANT_ID) === tenantId;

		function close() {
			generation++;
			if (!socket) return;
			socket.disconnect();
			socket = undefined;
			oidFlowClientAuthMaterialManager.clear();
		}

		async function connect() {
			if (!WEBSOCKET_TRANSPORT_ALLOWED || !WS_URL || !isLoggedIn || epoch == null || !active()) {
				throw new Error('No transport available for credential issuance');
			}

			if (!socket) {
				const current = generation;
				const { raw } = await authTokens.ensureBackendToken();
				if (!raw || !active() || generation !== current) throw new Error('Issuance session ended');
				const evaluateIssuerTrust = createIssuerTrustEvaluator({
					httpClient, tenantId, backendUrl: BACKEND_URL, getAuthToken: () => raw,
				});
				const ws = new OIDFlowWebSocketTransport(WS_URL, raw, tenantId, evaluateIssuerTrust);
				socket = ws;
				ws.onSignRequest(request => {
					if (!active() || socket !== ws) throw new Error('Issuance session ended');
					return latest.current.handleSignRequest(request);
				});
				ws.onError(error => {
					if (active() && socket === ws && error instanceof OIDFlowError && error.code === 'AUTH_FAILED') {
						authTokens.registerBackendTokenRejection();
						close();
					}
				});
			}
			const ws = socket;
			await ws.connect();
			if (!active() || socket !== ws) throw new Error('Issuance session ended');
			return ws;
		}

		return { connect, close, get socket() { return socket; } };
	}, [epoch, tenantId, authTokens, httpClient, isLoggedIn, oidFlowClientAuthMaterialManager]);
}
