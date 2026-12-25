import { useContext } from 'react';
import { WalletCoreContext } from '@/context/WalletCoreContext';

export function useWalletCore() {
	return useContext(WalletCoreContext);
}
