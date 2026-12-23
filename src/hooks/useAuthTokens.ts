import { useContext } from 'react';
import { AuthTokens } from '@/lib/auth';
import { AuthTokensContext } from '@/context/AuthTokensContext';

export function useAuthTokens(): AuthTokens {
	const authTokens = useContext(AuthTokensContext);

	if (!authTokens) {
		throw new Error('useAuthTokens must be used within an AuthTokensContextProvider');
	}
	return authTokens;
}
