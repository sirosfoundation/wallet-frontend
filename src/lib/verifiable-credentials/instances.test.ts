import { describe, expect, it } from 'vitest';
import { TokenStatus } from '@sirosfoundation/token-status-list';
import type { ExtendedVcEntity, Instance } from '@/context/CredentialsContext';
import type { WalletState } from '@/services/WalletStateSchemaVersion3';
import { getLeastUsedCredentialInstance, isUsedUp } from './instances';

const BATCH = 7;

describe('getLeastUsedCredentialInstance', () => {
	it('picks the least used instance', () => {
		const { cList, walletState } = batch([
			{ sigCount: 2 },
			{ sigCount: 0 },
			{ sigCount: 1 },
		]);

		const credential = getLeastUsedCredentialInstance(
			BATCH,
			cList,
			walletState,
		);

		expect(credential?.instanceId).toBe(1);
	});

	it('skips revoked, suspended and rejected instances', () => {
		const { cList, walletState } = batch([
			{ sigCount: 0, status: TokenStatus.INVALID },
			{ sigCount: 0, status: TokenStatus.SUSPENDED },
			{ sigCount: 0, status: TokenStatus.REJECTED },
			{ sigCount: 3, status: TokenStatus.VALID },
		]);

		const credential = getLeastUsedCredentialInstance(
			BATCH,
			cList,
			walletState,
		);

		expect(credential?.instanceId).toBe(3);
	});

	it('returns null when every instance is blocked', () => {
		const { cList, walletState } = batch([
			{ sigCount: 0, status: TokenStatus.INVALID },
			{ sigCount: 1, status: TokenStatus.SUSPENDED },
		]);

		expect(
			getLeastUsedCredentialInstance(BATCH, cList, walletState),
		).toBeNull();
	});

	it('returns null for an unknown batch', () => {
		const { cList, walletState } = batch([{ sigCount: 0 }]);

		expect(
			getLeastUsedCredentialInstance(BATCH + 1, cList, walletState),
		).toBeNull();
	});

	it('picks only unused instances when the issuer forbids reuse', () => {
		const { cList, walletState } = batch(
			[{ sigCount: 1 }, { sigCount: 0 }],
			{ isReuseForbidden: true },
		);

		const credential = getLeastUsedCredentialInstance(
			BATCH,
			cList,
			walletState,
		);

		expect(credential?.instanceId).toBe(1);
	});

	it('returns null for a used up batch when the issuer forbids reuse', () => {
		const { cList, walletState } = batch(
			[{ sigCount: 1 }, { sigCount: 2 }],
			{ isReuseForbidden: true },
		);

		expect(
			getLeastUsedCredentialInstance(BATCH, cList, walletState),
		).toBeNull();
	});

	it('keeps presenting a used single credential even when the issuer forbids reuse', () => {
		const { cList, walletState } = batch([{ sigCount: 1 }], { isReuseForbidden: true });

		expect(
			getLeastUsedCredentialInstance(BATCH, cList, walletState)?.instanceId,
		).toBe(0);
	});
});

describe('isUsedUp', () => {
	it('is used up when reuse is forbidden and no instance is usable', () => {
		const { cList } = batch(
			[{ sigCount: 1 }, { sigCount: 0, status: TokenStatus.INVALID }],
			{ isReuseForbidden: true },
		);

		expect(isUsedUp(cList[0])).toBe(true);
	});

	it('is not used up while an instance is unused', () => {
		const { cList } = batch(
			[{ sigCount: 1 }, { sigCount: 0 }],
			{ isReuseForbidden: true },
		);

		expect(isUsedUp(cList[0])).toBe(false);
	});

	it('is never used up when reuse is allowed', () => {
		const { cList } = batch([{ sigCount: 1 }], { isReuseForbidden: false });

		expect(isUsedUp(cList[0])).toBe(false);
	});

	it('is never used up for a single credential', () => {
		const { cList } = batch([{ sigCount: 1 }], { isReuseForbidden: true });

		expect(isUsedUp(cList[0])).toBe(false);
	});
});

function batch(
	instances: Partial<Instance>[],
	extra: Partial<ExtendedVcEntity> = {},
) {
	const full: Instance[] = instances.map((instance, instanceId) => ({
		credentialId: 100 + instanceId,
		instanceId,
		sigCount: 0,
		...instance,
	}));

	const cList = [
		{ batchId: BATCH, instances: full, ...extra },
	] as unknown as ExtendedVcEntity[];
	const walletState = {
		credentials: full.map(({ credentialId, instanceId }) => ({
			credentialId,
			instanceId,
			batchId: BATCH,
		})),
	} as unknown as WalletState;

	return { cList, walletState };
}
