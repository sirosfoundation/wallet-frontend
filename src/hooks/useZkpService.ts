import { useContext } from 'react';
import { ZkpServiceContext } from '@/context/ZkpServiceContext';
import type { ZkpService } from '@/lib/zkp-service';

/**
 * The ZKP service, or `null` where the deployment serves no presenter wasm.
 *
 * A caller that needs one refuses the presentation and says why; it does not
 * throw on `null`, because a wallet with no presenter is a valid wallet.
 */
export function useZkpService(): ZkpService | null {
	const context = useContext(ZkpServiceContext);
	if (!context) {
		throw new Error('useZkpService must be used within a ZkpServiceProvider');
	}
	return context.zkpService;
}
