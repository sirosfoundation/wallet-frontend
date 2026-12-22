import type { ReviewOption } from '@sirosfoundation/siros-wallet-core';
import { expect, it, vi } from 'vitest';
import { presentationHistory } from './history';

const option: ReviewOption = {
	credential_id: '412',
	format: 'dc+sd-jwt',
	type: 'PID',
	card: { title: 'Identity', icon: { kind: 'pending' } },
	items: [{ id: ['city'], label: 'City', value: 'Paris', raw: 'private' }],
};

function fixture() {
	const commit = vi.fn();
	const addPresentations = vi.fn().mockResolvedValue([{}, 'encrypted', commit]);
	const updatePrivateData = vi.fn();
	const session = { keystore: { addPresentations }, api: { updatePrivateData } };
	const save = presentationHistory(() => session);
	return { save, addPresentations, updatePrivateData, commit };
}

it('records each copy once in a single transaction without storing review data', async () => {
	const { save, addPresentations, updatePrivateData, commit } = fixture();
	const proof = { ...option, credential_id: '413', format: 'zkp_req' };
	await save('verifier', [proof, option, proof], () => {});

	expect(addPresentations).toHaveBeenCalledOnce();
	const [entries] = addPresentations.mock.calls[0];
	const { transactionId } = entries[0];
	expect(transactionId).toBeGreaterThan(0);
	expect(entries).toEqual([
		{ transactionId, audience: 'verifier', usedCredentialIds: [413], data: '' },
		{ transactionId, audience: 'verifier', usedCredentialIds: [412], data: '' },
	]);
	expect(updatePrivateData).toHaveBeenCalledWith('encrypted');
	expect(commit).toHaveBeenCalledOnce();
});

it('rejects missing or invalid IDs before staging any entry', async () => {
	const { save, addPresentations } = fixture();
	await expect(save('verifier', [], () => {})).rejects.toThrow();
	for (const credential_id of ['01', '-1', '1x', '9007199254740992']) {
		const selected = [option, { ...option, credential_id }];
		await expect(save('verifier', selected, () => {})).rejects.toThrow();
	}
	expect(addPresentations).not.toHaveBeenCalled();
});

it('stops before uploading or committing when the session ends', async () => {
	const { save, addPresentations, updatePrivateData, commit } = fixture();
	const first = new AbortController();
	addPresentations.mockImplementationOnce(async () => {
		first.abort();
		return [{}, 'encrypted', commit];
	});
	await expect(save('verifier', [option], () => first.signal.throwIfAborted()))
		.rejects.toThrow();
	expect(updatePrivateData).not.toHaveBeenCalled();

	const second = new AbortController();
	updatePrivateData.mockImplementationOnce(() => second.abort());
	await expect(save('verifier', [option], () => second.signal.throwIfAborted()))
		.rejects.toThrow();
	expect(commit).not.toHaveBeenCalled();
});

it('propagates a failed upload without committing', async () => {
	const { save, updatePrivateData, commit } = fixture();
	updatePrivateData.mockRejectedValueOnce(new Error('offline'));
	await expect(save('verifier', [option], () => {})).rejects.toThrow('offline');
	expect(commit).not.toHaveBeenCalled();
});
