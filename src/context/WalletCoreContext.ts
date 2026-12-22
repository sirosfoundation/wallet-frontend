import { createContext } from 'react';
import type { WalletCore } from '@/lib/wallet-core/WalletCore';

export const WalletCoreContext = createContext<WalletCore | null>(null);
