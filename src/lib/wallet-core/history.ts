// Copyright 2026 SIROS Foundation. BSD 2-Clause License.
import type { ReviewOption } from '@sirosfoundation/siros-wallet-core';
import type { SessionContextValue } from '@/context/SessionContext';
import { WalletStateUtils } from '@/services/WalletStateUtils';

type HistorySession = {
	keystore: Pick<SessionContextValue['keystore'], 'addPresentations'>;
	api: Pick<SessionContextValue['api'], 'updatePrivateData'>;
};

/** Record each used copy once under the same transaction, after delivery. */
export function presentationHistory(current: () => HistorySession) {
	return async (
		audience: string,
		selected: ReviewOption[],
		check: () => void,
	): Promise<void> => {
		check();
		const ids = new Set(selected.map(credentialId));
		if (!ids.size) throw new Error('Missing presentation selection');

		const transactionId = WalletStateUtils.getRandomUint32();
		const entries = Array.from(ids, id => ({
			transactionId,
			audience,
			usedCredentialIds: [id],
			// The engine returns no disclosed credential. Never reconstruct
			// one from review text or substitute the original wallet copy.
			data: '',
		}));

		const [, encrypted, commit] = await current().keystore.addPresentations(entries);
		check();
		await current().api.updatePrivateData(encrypted);
		check();
		await commit();
	};
}

function credentialId({ credential_id }: ReviewOption): number {
	const id = Number(credential_id);
	if (!Number.isSafeInteger(id) || id < 0 || String(id) !== credential_id) {
		throw new Error('Invalid wallet reference');
	}
	return id;
}
