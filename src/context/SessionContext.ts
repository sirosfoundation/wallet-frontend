import React, { createContext } from 'react';
import { BackendApi } from '../api';
import type { LocalStorageKeystore } from '../services/LocalStorageKeystore';
import { HpkeConfig } from '@/lib/utils/ohttpHelpers';
import { OIDFlowClientAuthStore } from '@/hooks/useOIDFlowClientAuthStore';
import { AuthTokens } from '@/lib/auth';
import type { TrustedPasskeyChainManager } from '@/lib/trusted-passkey-chain';

export type SessionContextValue = {
	api: BackendApi,
	isLoggedIn: boolean,
	keystore: LocalStorageKeystore,
	logout: () => Promise<void>,
	consumeSessionCleared: () => boolean,
	obliviousKeyConfig: HpkeConfig,
	oidFlowClientAuthMaterialManager: OIDFlowClientAuthStore,
	authTokens: AuthTokens,
	trustedPasskeyChain: TrustedPasskeyChainManager | null,
};

const SessionContext: React.Context<SessionContextValue> = createContext({
	api: undefined,
	isLoggedIn: false,
	keystore: undefined,
	obliviousKeyConfig: null,
	logout: async () => { },
	consumeSessionCleared: () => false,
	oidFlowClientAuthMaterialManager: undefined,
	authTokens: undefined,
	trustedPasskeyChain: null,
});

export default SessionContext;
