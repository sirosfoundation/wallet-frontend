import { describe, it, expect } from 'vitest';
import { TokenStatus } from '@sirosfoundation/token-status-list';
import type { ExtendedVcEntity } from '@/context/CredentialsContext';
import { ReissueNotice } from '@/lib/openid-reissuance/resources';
import { CREDENTIAL_STATUSES, getCredentialStatuses } from './credential-status';

describe('getCredentialStatuses', () => {
	it('returns nothing for a healthy credential', () => {
		expect(getCredentialStatuses(entity())).toEqual([]);
	});

	it('returns nothing when there is no credential at all', () => {
		expect(getCredentialStatuses(undefined)).toEqual([]);
	});

	it.each([
		['INVALID', TokenStatus.INVALID],
		['REJECTED', TokenStatus.REJECTED],
	])('reports %s as invalid', (_name, status) => {
		expect(getCredentialStatuses(entity({ status }))).toEqual([
			CREDENTIAL_STATUSES.invalid,
		]);
	});

	it('reports a suspended credential', () => {
		expect(getCredentialStatuses(entity({ status: TokenStatus.SUSPENDED }))).toEqual([
			CREDENTIAL_STATUSES.suspended,
		]);
	});

	it('reports an expired credential', () => {
		expect(getCredentialStatuses(entity({ isExpired: true }))).toEqual([
			CREDENTIAL_STATUSES.expired,
		]);
	});

	it('reports a used-up batch when the issuer forbids reuse and nothing is usable', () => {
		const vcEntity = entity({
			isReuseForbidden: true,
			instances: usedInstances(),
		} as Partial<ExtendedVcEntity>);

		expect(getCredentialStatuses(vcEntity)).toEqual([CREDENTIAL_STATUSES.usedUp]);
	});

	it('reports an exhausted batch', () => {
		expect(getCredentialStatuses(entity({ isBatchExhausted: true }))).toEqual([
			CREDENTIAL_STATUSES.batchExhausted,
		]);
	});

	it('prefers used-up over batch exhausted', () => {
		const vcEntity = entity({
			isReuseForbidden: true,
			isBatchExhausted: true,
			instances: usedInstances(),
		} as Partial<ExtendedVcEntity>);

		expect(getCredentialStatuses(vcEntity)).toEqual([CREDENTIAL_STATUSES.usedUp]);
	});

	it('lists the most severe status first', () => {
		const vcEntity = entity({
			status: TokenStatus.INVALID,
			isExpired: true,
			isBatchExhausted: true,
		});

		expect(getCredentialStatuses(vcEntity)).toEqual([
			CREDENTIAL_STATUSES.invalid,
			CREDENTIAL_STATUSES.expired,
			CREDENTIAL_STATUSES.batchExhausted,
		]);
	});

	it.each([
		[ReissueNotice.REISSUE_FAILED, CREDENTIAL_STATUSES.reissueFailed],
		[ReissueNotice.HARDWARE_BOUND, CREDENTIAL_STATUSES.reissueSoon],
		[ReissueNotice.NO_REFRESH_TOKEN, CREDENTIAL_STATUSES.reissueSoon],
		[ReissueNotice.OFFLINE, CREDENTIAL_STATUSES.reissueOffline],
	])('maps the %s notice to its status', (notice, expected) => {
		expect(getCredentialStatuses(entity(), notice)).toEqual([expected]);
	});

	it.each([
		['expired', { isExpired: true }, [CREDENTIAL_STATUSES.expired]],
		['batch exhausted', { isBatchExhausted: true }, [CREDENTIAL_STATUSES.batchExhausted]],
	])('suppresses notices for a credential that is %s', (_name, over, expected) => {
		const statuses = getCredentialStatuses(
			entity(over),
			ReissueNotice.REISSUE_FAILED,
		);

		expect(statuses).toEqual(expected);
	});

	it('suppresses notices for a used-up batch', () => {
		const vcEntity = entity({
			isReuseForbidden: true,
			instances: usedInstances(),
		} as Partial<ExtendedVcEntity>);

		expect(getCredentialStatuses(vcEntity, ReissueNotice.OFFLINE)).toEqual([
			CREDENTIAL_STATUSES.usedUp,
		]);
	});

	it('ignores an unknown notice', () => {
		expect(getCredentialStatuses(entity(), 'something-else' as ReissueNotice)).toEqual([]);
	});
});

/**
 * Only the fields getCredentialStatuses reads. `instances` drives isUsedUp,
 * which treats an instance as usable when it is unused and not blocked.
 */
function entity(over: Partial<ExtendedVcEntity> = {}): ExtendedVcEntity {
	return {
		status: TokenStatus.VALID,
		isExpired: false,
		isBatchExhausted: false,
		isReuseForbidden: false,
		instances: [{ instanceId: 0, sigCount: 0, status: TokenStatus.VALID }],
		...over,
	} as ExtendedVcEntity;
}

function usedInstances(): ExtendedVcEntity['instances'] {
	return [
		{ credentialId: 1, instanceId: 0, sigCount: 1, status: TokenStatus.VALID },
		{ credentialId: 2, instanceId: 1, sigCount: 1, status: TokenStatus.VALID },
	];
}
