import { useEffect, useContext } from 'react';
import { useOIDFlowTransportSafe } from '@/context/OIDFlowTransportContext';
import SessionContext from '@/context/SessionContext';
import { logger } from '@/logger';
import { useOIDFlowSignHandler } from './useOIDFlowSignHandler';

/** Register issuance proof and client authentication callbacks for this session. */
export function useWebSocketSignHandler(): void {
	const transportContext = useOIDFlowTransportSafe();
	const sessionContext = useContext(SessionContext);
	const keystore = sessionContext?.keystore;
	const registerSignHandler = transportContext?.registerSignHandler;
	const transportType = transportContext?.transportType;
	const { handleSignRequest } = useOIDFlowSignHandler();

	// Register the sign handler when transport is websocket
	useEffect(() => {
		if (transportType !== 'websocket' || !registerSignHandler || !keystore) {
			return;
		}

		logger.debug('[WS Sign Handler] Registering sign handler');
		const unsubscribe = registerSignHandler(handleSignRequest);

		return () => {
			logger.debug('[WS Sign Handler] Unregistering sign handler');
			unsubscribe();
		};
	}, [transportType, registerSignHandler, keystore, handleSignRequest]);
}

export default useWebSocketSignHandler;
