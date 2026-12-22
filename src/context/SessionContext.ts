import React, { createContext } from 'react';
import { BackendApi } from '../api';
import { HpkeConfig } from '@/lib/utils/ohttpHelpers';
import { OIDFlowClientAuthStore } from '@/hooks/useOIDFlowClientAuthStore';
import { AuthTokens } from '@/lib/auth';

export type SessionContextValue = {
	api: BackendApi,
	isLoggedIn: boolean,
	logout: () => Promise<void>,
	forgetUser: (userHandleB64u: string) => Promise<void>,
	hasUnsyncedChanges: (userHandleB64u: string) => Promise<boolean>,
	consumeSessionCleared: () => boolean,
	obliviousKeyConfig: HpkeConfig,
	oidFlowClientAuthMaterialManager: OIDFlowClientAuthStore,
	authTokens: AuthTokens,
};

const SessionContext: React.Context<SessionContextValue> = createContext({
	api: undefined,
	isLoggedIn: false,
	obliviousKeyConfig: null,
	logout: async () => { },
	forgetUser: async () => { },
	hasUnsyncedChanges: async () => false,
	consumeSessionCleared: () => false,
	oidFlowClientAuthMaterialManager: undefined,
	authTokens: undefined,
	trustedPasskeyChain: null,
});

export default SessionContext;
