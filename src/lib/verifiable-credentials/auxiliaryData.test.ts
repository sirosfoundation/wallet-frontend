import { describe, expect, it, vi } from 'vitest';
import { base64url } from 'jose';
import {
	acceptAuxiliaryData,
	readAuxiliaryData,
	secretSeedOf,
	type HashCommitmentEntry,
	type SeedCommitmentCheck,
} from './auxiliaryData';

const NAMESPACE = 'eu.europa.ec.eudi.nym_auth.1';
const SEED = new Uint8Array([
	0, 17, 34, 51, 68, 85, 102, 118, 136, 153, 170, 187, 204, 221, 238, 255,
]);
const CREDENTIAL = 'the-mdoc-as-issued';

function entry(overrides: Partial<HashCommitmentEntry> = {}): HashCommitmentEntry {
	return {
		type: 'hash_commitment',
		alg: 'sha-256',
		path: [NAMESPACE, 'ssc'],
		opening: base64url.encode(SEED),
		...overrides,
	} as HashCommitmentEntry;
}

function responseWith(...auxiliaryData: unknown[]) {
	return { display: [{ name: 'Nym' }], auxiliary_data: auxiliaryData };
}

const commits: SeedCommitmentCheck = async () => ({ commits: true });
const doesNotCommit: SeedCommitmentCheck = async () => ({ commits: false });
const cannotJudge: SeedCommitmentCheck = async () => null;

describe('readAuxiliaryData', () => {
	it('reads a well-formed hash commitment', () => {
		const { entries, refusals } = readAuxiliaryData(responseWith(entry()));

		expect(refusals).toEqual([]);
		expect(entries).toEqual([entry()]);
	});

	it('has nothing to read when the response carries no auxiliary data', () => {
		expect(readAuxiliaryData({ display: [] })).toEqual({ entries: [], refusals: [] });
		expect(readAuxiliaryData(undefined)).toEqual({ entries: [], refusals: [] });
	});

	// A later profile may add a type or a digest; the rest of the response is
	// still worth storing, so an unknown entry is reported and skipped.
	it('skips an entry of a type or digest it does not know', () => {
		const { entries, refusals } = readAuxiliaryData(
			responseWith({ type: 'something_else' }, entry({ alg: 'sha-512' as never }), entry()),
		);

		expect(refusals).toEqual(['type_unknown', 'alg_unsupported']);
		expect(entries).toEqual([entry()]);
	});

	it.each([
		['auxiliary_data_not_array', { auxiliary_data: 'x' }],
		['entry_not_object', responseWith('x')],
		['path_invalid', responseWith(entry({ path: ['only-one'] }))],
		['path_invalid', responseWith(entry({ path: [NAMESPACE, ''] }))],
		['path_invalid', responseWith(entry({ path: [NAMESPACE, 'ssc', 'extra'] }))],
		['opening_invalid', responseWith(entry({ opening: '' }))],
		['opening_invalid', responseWith(entry({ opening: 'not base64url!' }))],
		['opening_invalid', responseWith(entry({ opening: 42 as never }))],
	])('refuses %s', (refusal, metadata) => {
		expect(readAuxiliaryData(metadata).refusals).toEqual([refusal]);
	});
});

describe('acceptAuxiliaryData', () => {
	const stored = {
		type: 'hash_commitment',
		value: { alg: 'sha-256', path: [NAMESPACE, 'ssc'], opening: base64url.encode(SEED) },
	};

	it('stores an opening the check accepts', async () => {
		const check = vi.fn(commits);

		const result = await acceptAuxiliaryData(responseWith(entry()), CREDENTIAL, check);

		expect(result).toEqual({ entries: [stored], refusals: [], unchecked: 0 });
		expect(check).toHaveBeenCalledWith(CREDENTIAL, SEED);
	});

	// The seed of another credential. It would fail later, in a presentation,
	// where nothing could say why - so it never reaches the store.
	it('stores nothing when the check rejects the opening', async () => {
		const result = await acceptAuxiliaryData(responseWith(entry()), CREDENTIAL, doesNotCommit);

		expect(result).toEqual({
			entries: [],
			refusals: ['commitment_mismatch'],
			unchecked: 0,
		});
	});

	// The engine's rule: "cannot judge" fails open. The record stores as
	// delivered and the proving step validates the document itself.
	it.each([
		['the check cannot judge', cannotJudge],
		['no check is supplied', undefined],
	])('stores the opening unchecked when %s', async (_name, check) => {
		const result = await acceptAuxiliaryData(responseWith(entry()), CREDENTIAL, check);

		expect(result).toEqual({ entries: [stored], refusals: [], unchecked: 1 });
	});

	it('judges each entry on its own', async () => {
		const second = entry({ path: [NAMESPACE, 'psc'] });
		const check: SeedCommitmentCheck = async (_credential, seed) => ({
			commits: seed.length === SEED.length,
		});

		const result = await acceptAuxiliaryData(
			responseWith(entry(), { ...second, opening: base64url.encode(new Uint8Array(8)) }),
			CREDENTIAL,
			check,
		);

		expect(result.entries).toEqual([stored]);
		expect(result.refusals).toEqual(['commitment_mismatch']);
	});
});

describe('secretSeedOf', () => {
	it('reads back the seed stored for a path', async () => {
		const { entries } = await acceptAuxiliaryData(responseWith(entry()), CREDENTIAL, commits);

		expect(secretSeedOf(entries, [NAMESPACE, 'ssc'])).toEqual(SEED);
	});

	it('has no seed for another path, or for a credential with no metadata', () => {
		expect(secretSeedOf([], [NAMESPACE, 'ssc'])).toBeUndefined();
		expect(secretSeedOf(undefined, [NAMESPACE, 'ssc'])).toBeUndefined();
		expect(
			secretSeedOf(
				[{ type: 'hash_commitment', value: { path: [NAMESPACE, 'psc'], opening: 'AA' } }],
				[NAMESPACE, 'ssc'],
			),
		).toBeUndefined();
	});

	it('ignores metadata entries that are not commitments', () => {
		expect(
			secretSeedOf([{ type: 'display', value: { name: 'Nym' } }], [NAMESPACE, 'ssc']),
		).toBeUndefined();
	});
});
