import { WalletState, WalletStateCredential } from "@/services/WalletStateSchemaVersion3";
import { compareBy } from '@/lib/utils';
import type { ExtendedVcEntity, Instance } from "@/context/CredentialsContext";
import { TokenStatus } from "@sirosfoundation/token-status-list";

/**
 * Whether the instance can still be presented: unused and not revoked or suspended.
 */
export function isUsableInstance(instance: Pick<Instance, 'sigCount' | 'status'>): boolean {
	return instance.sigCount === 0 && !TokenStatus.isBlocked(instance.status);
}

/**
 * Whether the batch can't be presented any more: the issuer forbids reuse and no instance is usable.
 *
 * A single credential (one instance) is not treated as a batch, the same as for
 * exhaustion and renewal: it stays presentable and is renewed before it expires.
 * We assume that a issuer in this configuration is not indended to batch-issue
 * credentials.
 */
export function isUsedUp(
	vcEntity: Pick<ExtendedVcEntity, 'isReuseForbidden' | 'instances'>,
): boolean {
	return vcEntity.isReuseForbidden
		&& vcEntity.instances.length > 1
		&& !vcEntity.instances.some(isUsableInstance);
}

export function getLeastUsedCredentialInstance(
	batchId: number,
	cList: ExtendedVcEntity[],
	walletState: WalletState,
): WalletStateCredential | null {
	const credByBatchId = cList.find((c) => c.batchId === batchId);
	if (!credByBatchId) return null;
	// Single credentials ignore the reuse policy, see isUsedUp.
	const onlyUnused = credByBatchId.isReuseForbidden && credByBatchId.instances.length > 1;
	const instances = credByBatchId.instances.filter((i) =>
		onlyUnused ? isUsableInstance(i) : !TokenStatus.isBlocked(i.status),
	);
	instances.sort(compareBy((c) => c.sigCount));
	const leastUsedInstance = instances[0];
	if (!leastUsedInstance) return null;
	const { instanceId } = leastUsedInstance;
	const credential = walletState.credentials.find(
		(c) => c.batchId === batchId && c.instanceId === instanceId,
	);
	if (!credential) {
		return null;
	}
	return credential;
}
