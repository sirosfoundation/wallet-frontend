import { TokenStatus } from '@sirosfoundation/token-status-list';
import type { CredentialReusePolicy } from 'wallet-common';
import type { ExtendedVcEntity } from '@/context/CredentialsContext';
import type{ OID4VCIRefreshEntry } from '@/services/extensions/oid4vci-refresh';
import { requirementsForCredential } from '@/lib/wscd-manager/utils';
import { isUsableInstance } from '@/lib/verifiable-credentials';
import { ReissueBlocker } from './types';
import { ReissueNotice } from './resources';

type ReuseOption = CredentialReusePolicy['options'][number];

// Method D (per_relying_party) is not supported.
const SUPPORTED_REUSE_METHODS = new Set([
	'once_only',
	'limited_time',
	'rotating_batch',
]);

/**
 * When the batch should be reissued: now if it is running out of instances,
 * otherwise when little of its validity is left. Null if it never should,
 * e.g. when revoked. The issuer's reuse policy sets the thresholds, any it
 * leaves out fall back to fewer than 2 usable instances and 10% validity left.
 */
export function reissueDueAt(
	credential: ExtendedVcEntity,
	now: Date = new Date(),
	reusePolicy?: CredentialReusePolicy,
): Date | null {
	if (TokenStatus.isBlocked(credential.status)) return null;

	const option = selectReuseOption(reusePolicy);
	if (isRunningLow(credential, option?.reissue_trigger_unused)) return now;

	return validityDueAt(credential, option?.reissue_trigger_lifetime_left);
}

function selectReuseOption(
	reusePolicy: CredentialReusePolicy | undefined,
): ReuseOption | undefined {
	return reusePolicy?.options.find(({ details }) =>
		details?.length &&
		details.every((method) => SUPPORTED_REUSE_METHODS.has(reuseMethod(method))),
	);
}

/**
 * Whether the issuer's policy says each instance may be presented only once.
 */
export function forbidsReuse(reusePolicy?: CredentialReusePolicy): boolean {
	return selectReuseOption(reusePolicy)?.details
		?.some((method) => reuseMethod(method) === 'once_only') ?? false;
}

function reuseMethod(method: string): string {
	return method.replaceAll('-', '_');
}

function validityDueAt(
	credential: ExtendedVcEntity,
	lifetimeLeftSeconds: number | undefined,
): Date | null {
	const { validFrom, validUntil, signed } =
		credential.parsedCredential.validityInfo;
	if (!validUntil) return null;

	if (lifetimeLeftSeconds !== undefined) {
		return new Date(validUntil.getTime() - lifetimeLeftSeconds * 1000);
	}

	const start = validFrom ?? signed;
	if (!start) return null;

	const total = validUntil.getTime() - start.getTime();

	return new Date(validUntil.getTime() - total * 0.1);
}

function isRunningLow(
	credential: ExtendedVcEntity,
	triggerUnused: number | undefined,
): boolean {
	const instances = credential.instances;
	const usable = instances.filter(isUsableInstance).length;

	if (triggerUnused !== undefined) return usable <= triggerUnused;
	if (instances.length < 2) return false;

	return usable < 2;
}

/**
 * Why the batch can't be reissued in the background, if it can't.
 */
export function reissueBlocker(
	credential: ExtendedVcEntity,
	refreshEntry: OID4VCIRefreshEntry | undefined,
): ReissueBlocker | undefined {
	if (!refreshEntry) return ReissueNotice.NO_REFRESH_TOKEN;
	if (refreshEntry.dpopKid) return ReissueNotice.HARDWARE_BOUND;

	const keyNeedsUser = requirementsForCredential(credential.kid).factors
		.some((factor) => factor.kind !== 'none');
	if (keyNeedsUser) return ReissueNotice.HARDWARE_BOUND;

	return undefined;
}
