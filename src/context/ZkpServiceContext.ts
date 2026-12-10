import { createContext } from 'react';
import type { ZkpService } from '@/lib/zkp-service';

export type ZkpServiceContextValue = {
	/**
	 * The service, or `null` where the deployment serves no presenter: a wallet
	 * without one works, it just cannot make a zero-knowledge presentation.
	 */
	zkpService: ZkpService | null;
};

export const ZkpServiceContext = createContext<ZkpServiceContextValue | null>(null);
