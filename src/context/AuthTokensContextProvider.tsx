import { FC, PropsWithChildren, useMemo } from 'react';
import { AuthTokens } from '@/lib/auth';
import { useAuthServerClient } from '@/hooks/useAuthServerClient';
import { getTenantFromUrlPath } from '@/lib/tenant';
import { AuthTokensContext } from './AuthTokensContext';

export const AuthTokensContextProvider: FC<PropsWithChildren> = ({
	children,
}) => {
	const authServerClient = useAuthServerClient();
	const tenantId = getTenantFromUrlPath();

	const authTokens = useMemo(
		() => AuthTokens.fromStorage({
			authServerClient,
			tenantId,
			storage: window.sessionStorage,
		}),
		[authServerClient, tenantId],
	);

	return (
		<AuthTokensContext.Provider value={authTokens}>
			{children}
		</AuthTokensContext.Provider>
	);
};
