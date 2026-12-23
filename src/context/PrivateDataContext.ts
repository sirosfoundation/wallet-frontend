import { createContext } from 'react';
import type { CurrentSchema } from '@/services/WalletStateSchema';
import type { PrivateData } from '@/lib/private-data';

export type PrivateDataContextValue = {
	privateData: PrivateData,
	isOpen: boolean,
	isResumed: boolean,
	needsPasskey: boolean,
	state: CurrentSchema.WalletState | null,
};

export const PrivateDataContext = createContext<PrivateDataContextValue | null>(
	null,
);
