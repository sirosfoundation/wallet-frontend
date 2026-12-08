import { describe, expect, it } from 'vitest';
import { reviewZkpReqRequest } from './reviewRequest';
import type { ZkpReqReview } from './types';

/**
 * The reference vectors drive this suite: every case the Rust implementation
 * pins, answered by the TypeScript one. See `__vectors__/README.md`.
 */
const vectors = import.meta.glob<VectorFile>('./__vectors__/*.json', {
	eager: true,
	import: 'default',
});

interface VectorFile {
	description: string;
	query?: unknown;
	query_text?: string;
	client_metadata?: unknown;
	client_metadata_text?: string;
	expect:
		| { valid: { options: number[][]; req_sets: boolean } }
		| { error: string; item?: number; option?: number };
}

/** Text that is not JSON reads as `null`, as the reference harness has it. */
function input(value: unknown, text: string | undefined): unknown {
	if (value !== undefined) return value;
	if (text === undefined) return null;
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

/** The review in the vectors' own shape, so the comparison is literal. */
function verdict(review: ZkpReqReview) {
	if (review.outcome === 'valid') {
		return {
			valid: { options: review.query.options, req_sets: review.query.hasReqSets },
		};
	}
	const { code, item, option } = review.refusal;
	return {
		error: code,
		...(item === undefined ? {} : { item }),
		...(option === undefined ? {} : { option }),
	};
}

describe('reviewZkpReqRequest', () => {
	const cases = Object.entries(vectors).map(([path, vector]) => ({
		name: path.replace('./__vectors__/', '').replace('.json', ''),
		vector,
	}));

	it('has the reference vectors', () => {
		expect(cases.length).toBeGreaterThan(40);
	});

	it.each(cases)('$name', ({ vector }) => {
		const review = reviewZkpReqRequest(
			input(vector.query, vector.query_text),
			input(vector.client_metadata, vector.client_metadata_text),
		);

		expect(verdict(review)).toEqual(vector.expect);
	});
});
