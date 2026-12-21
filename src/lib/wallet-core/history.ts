// Copyright 2026 SIROS Foundation. BSD 2-Clause License.
import type { ReviewItem, ReviewOption, ReviewText } from '@sirosfoundation/siros-wallet-core';
import type { SessionContextValue } from '@/context/SessionContext';
import { z } from 'zod';

const receipt = z.object({
	kind: z.literal('siros.review.v1'),
	cards: z.array(z.object({
		title: z.string(),
		proof: z.boolean(),
		fields: z.array(z.object({ label: z.string(), value: z.string().optional() })),
	})).min(1),
});

export function readReceipt(data: string) {
	if (!data?.startsWith('{')) return;
	try {
		return receipt.safeParse(JSON.parse(data)).data?.cards;
	} catch {
		return;
	}
}

function text(value: ReviewText): string {
	return typeof value === 'string' ? value : value.text;
}

function fields(items: ReviewItem[], parent = ''): { label: string; value?: string }[] {
	return items.flatMap(item => {
		const label = parent + text(item.label);
		const value = item.value;
		const children = fields(item.items ?? [], label + ' › ');
		if (value === undefined && children.length) return children;
		const visible = typeof value === 'string' || (value && 'text' in value) ? text(value) : undefined;
		return [{ label, value: visible }, ...children];
	});
}

/** One encrypted history event per transaction. Count an instance once even when several slots used it. */
export async function savePresentation(
	{ keystore, api }: Pick<SessionContextValue, 'keystore' | 'api'>,
	audience: string,
	selected: ReviewOption[],
	check: () => void,
): Promise<void> {
	check();
	const ids = selected.map(({ credential_id }) => {
		const id = Number(credential_id);
		if (!Number.isSafeInteger(id) || id < 0 || String(id) !== credential_id) throw new Error('Invalid wallet reference');
		return id;
	});
	if (!ids.length) throw new Error('Missing presentation selection');
	const cards = selected.map(({ card, items, format }) => ({
		title: text(card.title), proof: format === 'zkp_req', fields: fields(items),
	}));
	const [, encrypted, commit] = await keystore.addPresentations([{
		transactionId: crypto.getRandomValues(new Uint32Array(1))[0],
		data: JSON.stringify({ kind: receipt.shape.kind.value, cards }),
		usedCredentialIds: [...new Set(ids)],
		audience,
	}]);
	check();
	await api.updatePrivateData(encrypted);
	check();
	await commit();
	check();
}
