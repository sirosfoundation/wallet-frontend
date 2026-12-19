import { createContext } from 'react';
import type { CurrentSchema } from '@/services/WalletStateSchema';
import type { PrivateData, PrivateDataManager } from '@/lib/private-data';

export type PrivateDataContextValue = {
	privateData: PrivateData,
	manager: PrivateDataManager,
	isOpen: boolean,
	state: CurrentSchema.WalletState | null,
};

export const PrivateDataContext = createContext<PrivateDataContextValue | null>(
	null,
);
