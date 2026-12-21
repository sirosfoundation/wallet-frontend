import { describe, expect, it, vi } from 'vitest';
import { base64url } from 'jose';
import { cborEncode, DataItem } from '@auth0/mdl/lib/cbor';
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
		const check = vi.fn<SeedCommitmentCheck>(async (credential, seed) => {
			expect(credential).toBe(CREDENTIAL);
			expect(seed).toEqual(SEED);
			return { commits: true };
		});

		const result = await acceptAuxiliaryData(responseWith(entry()), CREDENTIAL, check);

		expect(result).toEqual({ entries: [stored], refusals: [], unchecked: 0 });
		expect(check.mock.calls[0][1]).toEqual(new Uint8Array(SEED.length));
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

		expect(secretSeedOf(entries, NAMESPACE)).toEqual(SEED);
	});

	it('has no seed for another path, or for a credential with no metadata', () => {
		expect(secretSeedOf([], NAMESPACE)).toBeUndefined();
		expect(secretSeedOf(undefined, NAMESPACE)).toBeUndefined();
		expect(
			secretSeedOf(
				[{ type: 'hash_commitment', value: { path: [NAMESPACE, 'psc'], opening: 'AA' } }],
				NAMESPACE,
			),
		).toBeUndefined();
	});

	it('ignores metadata entries that are not commitments', () => {
		expect(
			secretSeedOf([{ type: 'display', value: { name: 'Nym' } }], NAMESPACE),
		).toBeUndefined();
	});
});

describe('issuer-delivered BSC openings', () => {
	const item = { type: 'commitment', alg: 'aes-128', path: ['eu.nym_auth.v1', 'bsc'], opening: base64url.encode(SEED) };
	const fixed = {
		type: 'commitment', alg: 'aes-128',
		value_digest: { namespace: 'eu.nym_auth.v1', digest_id: 0 }, opening: item.opening,
	};

	const bsc = DataItem.fromData(new Map([['elementIdentifier', 'bsc']]));
	const issuerAuth = [null, null, cborEncode({ docType: NAMESPACE }), null];
	const withItems = base64url.encode(cborEncode({ issuerAuth, nameSpaces: new Map([['eu.nym_auth.v1', [bsc]]]) }));
	const compact = base64url.encode(cborEncode(new Map([['issuerAuth', issuerAuth]])));

	it.each([
		{ opening: item, matching: withItems, other: compact },
		{ opening: fixed, matching: compact, other: withItems },
	])('binds a verified opening to the declared layout', async ({ opening, matching, other }) => {
		const { entries, refusals } = await acceptAuxiliaryData(responseWith(opening), matching, commits);
		expect(refusals).toEqual([]);
		expect(entries).toEqual([{ type: 'auxiliary_data', value: [opening] }]);
		expect(secretSeedOf(entries, NAMESPACE)).toEqual(SEED);
		expect(secretSeedOf([...entries, ...entries], NAMESPACE)).toBeUndefined();
		const mismatch = await acceptAuxiliaryData(responseWith(opening), other, commits);
		expect(mismatch.entries).toEqual([]);
		expect(mismatch.refusals).toEqual(['path_invalid']);
	});

	it.each([doesNotCommit, cannotJudge, undefined])('requires a positive commitment check', async check => {
		const result = await acceptAuxiliaryData(responseWith(item), CREDENTIAL, check);
		expect(result.entries).toEqual([]);
		expect(result.refusals.length).toBe(1);
	});

	it.each([
		[{ ...item, path: ['eu.nym_auth.v1', 'psc'] }],
		[{ ...fixed, value_digest: { namespace: 'eu.nym_auth.v1', digest_id: 1 } }],
		[{ ...item, value_digest: fixed.value_digest }],
		[{ ...item, opening: 'AA' }],
		[[item, fixed]],
	])('refuses another location, a malformed opening or ambiguous entries', async value => {
		const metadata = responseWith(...(Array.isArray(value) ? value : [value]));
		const { entries, refusals } = await acceptAuxiliaryData(metadata, CREDENTIAL, commits);
		expect(entries).toEqual([]);
		expect(refusals.length).toBe(1);
	});
});
