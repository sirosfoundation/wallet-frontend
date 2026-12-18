import React, { createContext } from 'react';
import { BackendApi } from '../api';
import type { LocalStorageKeystore } from '../services/LocalStorageKeystore';
import { HpkeConfig } from '@/lib/utils/ohttpHelpers';
import { OIDFlowClientAuthStore } from '@/hooks/useOIDFlowClientAuthStore';
import { AuthTokens } from '@/lib/auth';

export type SessionContextValue = {
	api: BackendApi,
	isLoggedIn: boolean,
	keystore: LocalStorageKeystore,
	logout: () => Promise<void>,
	forgetUser: (userHandleB64u: string) => Promise<void>,
	consumeSessionCleared: () => boolean,
	obliviousKeyConfig: HpkeConfig,
	oidFlowClientAuthMaterialManager: OIDFlowClientAuthStore,
	authTokens: AuthTokens,
};

const SessionContext: React.Context<SessionContextValue> = createContext({
	api: undefined,
	isLoggedIn: false,
	keystore: undefined,
	obliviousKeyConfig: null,
	logout: async () => { },
	forgetUser: async () => { },
	consumeSessionCleared: () => false,
	oidFlowClientAuthMaterialManager: undefined,
	authTokens: undefined,
	trustedPasskeyChain: null,
});

export default SessionContext;
