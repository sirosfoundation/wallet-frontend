import { useContext } from 'react';
import {
	PrivateDataContext,
	type PrivateDataContextValue,
} from '@/context/PrivateDataContext';

export function usePrivateData(): PrivateDataContextValue {
	const value = useContext(PrivateDataContext);

	if (!value) {
		throw new Error('usePrivateData must be used within a PrivateDataContextProvider');
	}
	return value;
}
