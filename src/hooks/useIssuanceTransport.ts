import { useContext, useEffect, useRef, useState } from 'react';
import { BACKEND_URL, WEBSOCKET_TRANSPORT_ALLOWED, WS_URL } from '@/config';
import SessionContext from '@/context/SessionContext';
import { OIDFlowError } from '@/lib/openid-flow/errors';
import { OIDFlowWebSocketTransport } from '@/lib/openid-flow/transports/OIDFlowWebSocketTransport';
import { createIssuerTrustEvaluator } from '@/lib/services/TrustEvaluator';
import { DEFAULT_TENANT_ID, getTenantFromUrlPath } from '@/lib/tenant';
import { useHttpClient } from './useHttpClient';
import { useOIDFlowSignHandler } from './useOIDFlowSignHandler';

/** Open the socket only for the lifetime of an issuance callback. */
export function useIssuanceTransport() {
	const { authTokens, isLoggedIn, keystore } = useContext(SessionContext);
	const tenantId = getTenantFromUrlPath() ?? DEFAULT_TENANT_ID;
	const httpClient = useHttpClient();
	const { handleSignRequest } = useOIDFlowSignHandler();
	// Key generation replaces the keystore object without ending the unlock.
	const latest = useRef({ keystore, handleSignRequest });
	latest.current = { keystore, handleSignRequest };
	const epoch = keystore.getWalletSession();
	// Undefined while fetching the backend token, null if unavailable.
	const [transport, setTransport] = useState<OIDFlowWebSocketTransport | null>();

	useEffect(() => {
		if (!WEBSOCKET_TRANSPORT_ALLOWED || !WS_URL || !isLoggedIn || epoch == null) {
			setTransport(null);
			return;
		}

		let socket: OIDFlowWebSocketTransport | undefined;
		let closed = false;
		const active = () => !closed && latest.current.keystore.getWalletSession() === epoch &&
			(getTenantFromUrlPath() ?? DEFAULT_TENANT_ID) === tenantId;
		setTransport(undefined);
		authTokens.ensureBackendToken().then(({ raw }) => {
			if (!active()) return;
			if (!raw) return setTransport(null);
			const evaluateIssuerTrust = createIssuerTrustEvaluator({
				httpClient, tenantId, backendUrl: BACKEND_URL, getAuthToken: () => raw,
			});
			socket = new OIDFlowWebSocketTransport(WS_URL, raw, tenantId, evaluateIssuerTrust);
			socket.onSignRequest(request => {
				if (!active()) throw new Error('Issuance session ended');
				return latest.current.handleSignRequest(request);
			});
			socket.onError(error => {
				if (active() && error instanceof OIDFlowError && error.code === 'AUTH_FAILED') {
					authTokens.registerBackendTokenRejection();
					socket.disconnect();
				}
			});
			setTransport(socket);
		}).catch(() => {
			if (active()) setTransport(null);
		});
		return () => {
			closed = true;
			socket?.disconnect();
		};
	}, [epoch, tenantId, authTokens, httpClient, isLoggedIn]);

	return transport;
}
