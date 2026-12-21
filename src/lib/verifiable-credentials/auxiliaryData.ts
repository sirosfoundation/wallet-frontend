import { base64url } from 'jose';
import { decodeStoredMdoc, resolveMdocIssuerSigned } from './formats/mdoc';

/** The two wire formats for an issuer-delivered nym_auth opening. */
export interface HashCommitmentEntry {
	type: 'hash_commitment';
	alg: 'sha-256';
	path: string[];
	opening: string;
}

const NS = 'eu.nym_auth.v1';
type BscLocation =
	| { path: [typeof NS, 'bsc'] }
	| { value_digest: { namespace: typeof NS; digest_id: 0 } };

type BscEntry = BscLocation & { type: 'commitment'; alg: 'aes-128'; opening: string };
type Opening = HashCommitmentEntry | BscEntry;

export interface StoredMetadataEntry {
	type: string;
	value: unknown;
}

export type AuxiliaryDataRefusal =
	| 'auxiliary_data_not_array'
	| 'entry_not_object'
	| 'type_unknown'
	| 'alg_unsupported'
	| 'path_invalid'
	| 'opening_invalid'
	| 'ambiguous_opening'
	| 'commitment_unchecked'
	| 'commitment_mismatch';

export type SeedCommitmentCheck = (
	credential: string,
	seed: Uint8Array,
) => Promise<{ commits: boolean } | null>;

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function hasBscOpening(entries: readonly unknown[] | undefined): boolean {
	return entries?.some(item => isObject(item) && item.type === 'commitment') ?? false;
}

// The issuer opens BSC. A second location or the holder's PSC is never a substitute.
function bscLocation(entry: Record<string, unknown>): BscLocation | undefined {
	const { path, value_digest: digest } = entry;
	if (Array.isArray(path) && !('value_digest' in entry)
		&& path.length === 2 && path[0] === NS && path[1] === 'bsc') {
		return { path: [NS, 'bsc'] };
	}
	if (isObject(digest) && !('path' in entry) && digest.namespace === NS && digest.digest_id === 0) {
		return { value_digest: { namespace: NS, digest_id: 0 } };
	}
}

function readEntry(entry: unknown): Opening | AuxiliaryDataRefusal {
	if (!isObject(entry)) return 'entry_not_object';
	const { type, alg, path, opening } = entry;
	if (type !== 'hash_commitment' && type !== 'commitment') return 'type_unknown';
	if ((type === 'hash_commitment' && alg !== 'sha-256') ||
		(type === 'commitment' && alg !== 'aes-128')) return 'alg_unsupported';
	if (typeof opening !== 'string' || !/^[A-Za-z0-9_-]+$/.test(opening)) return 'opening_invalid';

	if (type === 'commitment') {
		const location = bscLocation(entry);
		if (!location) return 'path_invalid';
		return { type, alg: 'aes-128', ...location, opening };
	}
	if (!Array.isArray(path) || path.length !== 2 ||
		path.some(segment => typeof segment !== 'string' || !segment)) return 'path_invalid';
	return { type, alg: 'sha-256', path, opening };
}

/** Read the decrypted response only. Never read a seed from an issuer configuration. */
export function readAuxiliaryData(credentialMetadata: unknown): {
	entries: Opening[];
	refusals: AuxiliaryDataRefusal[];
} {
	const entries: Opening[] = [];
	const refusals: AuxiliaryDataRefusal[] = [];
	const raw = isObject(credentialMetadata) ? credentialMetadata.auxiliary_data : undefined;
	if (raw === undefined) return { entries, refusals };
	if (!Array.isArray(raw)) return { entries, refusals: ['auxiliary_data_not_array'] };
	if (raw.length > 1 && hasBscOpening(raw)) {
		return { entries, refusals: ['ambiguous_opening'] };
	}

	for (const item of raw) {
		const parsed = readEntry(item);
		if (typeof parsed === 'string') refusals.push(parsed);
		else entries.push(parsed);
	}
	return { entries, refusals };
}

// seedCommits checks the credential's own commitment. Also bind the issuer's
// declared location to that layout, since the WASM call takes no location.
function matchesLayout(credential: string, entry: BscEntry): boolean {
	const { nameSpaces } = resolveMdocIssuerSigned(decodeStoredMdoc(credential));
	if ('value_digest' in entry) return nameSpaces.size === 0;
	return nameSpaces.get(NS)?.some(item => {
		const data = item instanceof Map ? item : isObject(item) && item.data;
		return data instanceof Map && data.get('elementIdentifier') === 'bsc';
	}) ?? false;
}

function openingBytes(opening: string): Uint8Array | undefined {
	try {
		const seed = new Uint8Array(base64url.decode(opening));
		if (base64url.encode(seed) === opening) return seed;
	} catch {
		return undefined;
	}
}

/** Rust verifies each opening against the actual issued mdoc before we persist it. */
export async function acceptAuxiliaryData(
	credentialMetadata: unknown,
	credential: string,
	check?: SeedCommitmentCheck,
): Promise<{
	entries: StoredMetadataEntry[];
	refusals: AuxiliaryDataRefusal[];
	unchecked: number;
}> {
	const { entries, refusals } = readAuxiliaryData(credentialMetadata);
	const accepted: StoredMetadataEntry[] = [];
	let unchecked = 0;
	for (const entry of entries) {
		const seed = openingBytes(entry.opening);
		if (!seed || (entry.type === 'commitment' && seed.length !== 16)) {
			refusals.push('opening_invalid');
			continue;
		}

		let verdict;
		try {
			verdict = await check?.(credential, seed);
		} finally {
			seed.fill(0);
		}
		if (verdict?.commits === false) {
			refusals.push('commitment_mismatch');
		} else if (entry.type === 'commitment') {
			if (verdict?.commits !== true) refusals.push('commitment_unchecked');
			else if (!matchesLayout(credential, entry)) refusals.push('path_invalid');
			else accepted.push({ type: 'auxiliary_data', value: [entry] });
		} else {
			// Preserve the v0.1 storage contract for older wallet records.
			if (!verdict) unchecked += 1;
			accepted.push({
				type: entry.type,
				value: { alg: entry.alg, path: entry.path, opening: entry.opening },
			});
		}
	}
	return { entries: accepted, refusals, unchecked };
}

/** Read the selected copy's opening. The presenter checks it again during preparation. */
export function secretSeedOf(
	metadata: readonly StoredMetadataEntry[] | undefined,
	doctype: string,
): Uint8Array | undefined {
	const openings = metadata?.filter(item => item.type === 'auxiliary_data');
	if (openings?.length) {
		const [record] = openings;
		if (openings.length !== 1 || !Array.isArray(record.value) || record.value.length !== 1) return;
		const entry = readEntry(record.value[0]);
		if (typeof entry === 'string' || entry.type !== 'commitment') return;
		const seed = openingBytes(entry.opening);
		return seed?.length === 16 ? seed : undefined;
	}
	for (const entry of metadata ?? []) {
		if (entry.type !== 'hash_commitment' || !isObject(entry.value)) continue;
		const { path, opening } = entry.value;
		if (Array.isArray(path) && path.length === 2 && path[0] === doctype && path[1] === 'ssc'
			&& typeof opening === 'string') return openingBytes(opening);
	}
	return undefined;
}
