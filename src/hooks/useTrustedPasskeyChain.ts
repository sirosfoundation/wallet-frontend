import { useContext } from 'react';
import SessionContext from '@/context/SessionContext';

export function useTrustedPasskeyChain() {
	const { trustedPasskeyChain } = useContext(SessionContext);

	if (!trustedPasskeyChain) {
		throw new Error('No TrustedPasskeyChain context');
	}

	return trustedPasskeyChain;
}
