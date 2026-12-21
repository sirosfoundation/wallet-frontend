import { z } from 'zod';

const range = z.string().regex(/^\d+(?:\+|-\d*)$/);
const config = z.literal('known-offender-matching-ssc');

// Rust reviews the request. This screen can describe one complete option,
// with no choice between different proofs hidden behind the consent button.
const assertion = z.discriminatedUnion('fn_id', [
	z.object({
		fn_id: z.literal('age_check'),
		params: z.object({ range }),
	}),
	z.object({
		fn_id: z.literal('pseudonym'),
		params: z.object({ config }),
	}),
]);

const reviewable = z.object({
	_req: z.array(assertion).nonempty(),
	_req_sets: z.tuple([z.array(z.number())]).optional(),
});

const review = z.object({
	recipient: z.string().trim().min(1),
	assertions: z.array(z.discriminatedUnion('kind', [
		z.object({ kind: z.literal('age'), range }),
		z.object({ kind: z.literal('pseudonym'), config }),
	])).nonempty(),
});

export type ProofReview = z.infer<typeof review>;

// A tagged receipt, even an unreadable one, is never a credential.
export function readProofReceipt(data: string): { proof: ProofReview | null } | undefined {
	if (typeof data !== 'string' || !data.trimStart().startsWith('{')) return;
	let receipt;
	try {
		receipt = JSON.parse(data);
	} catch {
		return;
	}
	if (receipt?.kind !== 'zkp_req') return;
	return { proof: review.safeParse(receipt.proof).data ?? null };
}

export function proofReview(query: unknown, recipient: string): ProofReview | undefined {
	const result = reviewable.safeParse(query);
	if (!result.success || !recipient?.trim()) return;
	const { _req: items, _req_sets: sets } = result.data;
	const option = sets?.[0];
	if (option && (option.length !== items.length || !items.every((_, i) => option.includes(i)))) return;

	return {
		recipient,
		assertions: items.map(item => item.fn_id === 'age_check'
			? { kind: 'age', range: item.params.range }
			: { kind: 'pseudonym', config: item.params.config }),
	};
}
