import { createContext } from 'react';
import type { Authenticate } from '@/lib/wallet-core/authentication';
import type { WalletCapabilities } from '@/lib/wallet-core/inventory';
import type { OpenProofs } from '@/lib/wallet-core/present';

export interface PresentationCapabilities {
	/** Live registration documents, keys and wallet policy used for both search and review. */
	matching?: WalletCapabilities;
	openProofs?: OpenProofs;
	authenticate?: Authenticate;
}

const OpenID4VPContext = createContext<PresentationCapabilities>({});

export default OpenID4VPContext;
