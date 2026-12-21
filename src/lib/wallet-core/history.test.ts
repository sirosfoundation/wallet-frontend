import type { ReviewOption } from '@sirosfoundation/siros-wallet-core';
import { expect, it, vi } from 'vitest';
import { readReceipt, savePresentation } from './history';

const option: ReviewOption = {
	credential_id: '412', format: 'dc+sd-jwt', type: 'PID',
	card: { title: { text: 'Identity', spans: [] }, icon: { kind: 'pending' } },
	items: [{ id: ['hidden'], label: 'Address', items: [
		{ id: [], label: 'City', value: 'Paris', raw: 'private' },
		{ id: [], label: 'Picture', value: { kind: 'embedded', data: 'image-data', media: 'image/png', width: 1, height: 1 } },
	] }],
};

it('records only the reviewed text, counts each wallet copy once and stops on a session change', async () => {
	const commit = vi.fn();
	const addPresentations = vi.fn().mockResolvedValue([{}, 'encrypted', commit]);
	const updatePrivateData = vi.fn();
	const session = { keystore: { addPresentations }, api: { updatePrivateData } } as unknown as Parameters<typeof savePresentation>[0];
	const proof = { ...option, credential_id: '413', format: 'zkp_req', items: [] };
	await savePresentation(session, 'verifier', [proof, option, proof], () => {});
	const [stored] = addPresentations.mock.calls[0][0];
	expect(stored.usedCredentialIds).toEqual([413, 412]);
	expect(stored.data).not.toMatch(/image-data|hidden|private/);
	expect(readReceipt(stored.data)[1]).toEqual({
		title: 'Identity', proof: false,
		fields: [{ label: 'Address › City', value: 'Paris' }, { label: 'Address › Picture' }],
	});
	expect(readReceipt('issuer.jwt~')).toBeUndefined();
	expect(updatePrivateData).toHaveBeenCalledWith('encrypted');
	expect(commit).toHaveBeenCalledOnce();

	const controller = new AbortController();
	updatePrivateData.mockImplementationOnce(() => controller.abort());
	await expect(savePresentation(session, 'verifier', [option], () => controller.signal.throwIfAborted())).rejects.toThrow();
	expect(commit).toHaveBeenCalledOnce();
});
