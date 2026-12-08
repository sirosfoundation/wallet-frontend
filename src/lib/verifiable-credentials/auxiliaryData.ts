/**
 * The issuer's delivered secrets: `credential_metadata.auxiliary_data` of a
 * Credential Response.
 *
 * A nym_auth attestation carries a *commitment* to a secret seed — `ssc`, a
 * salted hash the issuer signed into the MSO — and the seed itself is delivered
 * beside the credential, in the response's own `credential_metadata`. The
 * wallet needs the seed to prove with: it is the value the zero-knowledge proof
 * opens the commitment with. Without it the attestation is inert.
 *
 * Two rules decide whether a delivered opening may be stored, both from
 * auxiliary-data v0.1:
 *
 * 1. **It must commit to its own credential**: `SHA-256(opening)` has to equal
 *    the commitment the credential carries. An opening that does not is not
 *    this credential's, and storing it would arm the proving path with a seed
 *    that can only fail — later, in a presentation, where the failure says
 *    nothing useful. **This module does not perform that check**: the presenter
 *    wasm does, through `seedCommits`, which walks the rulebook's own declared
 *    seed path rather than a name hardwired here. A caller passes it in.
 * 2. **It is response-level only.** The issuer's published configuration
 *    metadata may not carry `auxiliary_data`; a secret in a public document is
 *    not a secret. Callers pass the response's metadata here, never the
 *    configuration's.
 *
 * The check's third answer is "cannot judge" — not the rulebook's doctype, a
 * form it cannot read, a seed of the wrong length — and the engine's rule for
 * it is fail-open: the record stores as delivered, and the proving step
 * validates the document itself. A verdict of `false` is the only refusal.
 *
 * Reference: `siros-wallet-core`, the delivered-secret vectors of
 * `crates/siros-display`, and `seedCommits` of `proving/siros-zkp-req-wasm`.
 */

import { base64url } from 'jose';

/** The only commitment type and digest this version understands. */
const HASH_COMMITMENT = 'hash_commitment';
const SHA_256 = 'sha-256';

/**
 * The opening is base64url. The charset is checked here rather than left to the
 * decoder, because the decoders are lenient: `base64url.decode` of a string
 * holding a space answers bytes rather than throwing, and those bytes would
 * then be stored as a seed.
 */
const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** A delivered opening of a hash commitment the credential carries. */
export interface HashCommitmentEntry {
	type: typeof HASH_COMMITMENT;
	/** The digest the commitment was made with. */
	alg: typeof SHA_256;
	/** Where the commitment sits in the credential: `[namespace, element]`. */
	path: string[];
	/** The opening, base64url. 16 bytes for a nym_auth seed. */
	opening: string;
}

/**
 * How a stored entry looks in the wallet state (schema version 4's
 * `CredentialMetadataEntry`). Spelled structurally so this module does not
 * depend on the keystore.
 */
export interface StoredMetadataEntry {
	type: string;
	value: unknown;
}

/** Why a delivered entry was not stored. */
export type AuxiliaryDataRefusal =
	| 'auxiliary_data_not_array'
	| 'entry_not_object'
	| 'type_unknown'
	| 'alg_unsupported'
	| 'path_invalid'
	| 'opening_invalid'
	| 'commitment_mismatch';

/**
 * The receipt-time check, as `seedCommits` of the presenter wasm performs it:
 * `{ commits }` when it could judge, `null` when it could not.
 */
export type SeedCommitmentCheck = (
	credential: string,
	seed: Uint8Array,
) => Promise<{ commits: boolean } | null>;

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The hash-commitment entries of a response's `credential_metadata`, by shape
 * alone. An entry of a type or digest this version does not know is reported,
 * not thrown: a later profile may add one, and the rest of the response still
 * stores.
 */
export function readAuxiliaryData(credentialMetadata: unknown): {
	entries: HashCommitmentEntry[];
	refusals: AuxiliaryDataRefusal[];
} {
	const entries: HashCommitmentEntry[] = [];
	const refusals: AuxiliaryDataRefusal[] = [];

	const auxiliaryData = isObject(credentialMetadata)
		? credentialMetadata.auxiliary_data
		: undefined;
	if (auxiliaryData === undefined) return { entries, refusals };
	if (!Array.isArray(auxiliaryData)) {
		return { entries, refusals: ['auxiliary_data_not_array'] };
	}

	for (const entry of auxiliaryData) {
		if (!isObject(entry)) {
			refusals.push('entry_not_object');
		} else if (entry.type !== HASH_COMMITMENT) {
			refusals.push('type_unknown');
		} else if (entry.alg !== SHA_256) {
			refusals.push('alg_unsupported');
		} else if (
			!Array.isArray(entry.path) ||
			entry.path.length !== 2 ||
			entry.path.some((segment) => typeof segment !== 'string' || segment === '')
		) {
			// `[namespace, element]`: the mdoc shape, and the only one v0.1 has.
			refusals.push('path_invalid');
		} else if (typeof entry.opening !== 'string' || !BASE64URL.test(entry.opening)) {
			refusals.push('opening_invalid');
		} else {
			entries.push({
				type: HASH_COMMITMENT,
				alg: SHA_256,
				path: entry.path as string[],
				opening: entry.opening,
			});
		}
	}

	return { entries, refusals };
}

/**
 * The entries of a Credential Response worth storing with the credential.
 *
 * Refusals are returned rather than thrown: a credential whose delivered
 * opening does not commit to it is still a credential — it just cannot prove,
 * and the caller decides whether to store it, warn, or both. What never happens
 * is storing an opening the check rejected.
 *
 * `unchecked` counts the entries stored without a verdict, either because no
 * check was supplied or because it could not judge. They are stored on purpose
 * (the fail-open above); a caller that wants to tell the user so has the count.
 */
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
		if (!seed) {
			refusals.push('opening_invalid');
			continue;
		}

		const verdict = check ? await check(credential, seed) : null;
		if (verdict?.commits === false) {
			refusals.push('commitment_mismatch');
			continue;
		}
		if (!verdict) unchecked += 1;

		accepted.push({
			type: entry.type,
			value: { alg: entry.alg, path: entry.path, opening: entry.opening },
		});
	}

	return { entries: accepted, refusals, unchecked };
}

/** The opening's bytes, or `undefined` when it is not base64url. */
function openingBytes(opening: string): Uint8Array | undefined {
	try {
		// A plain Uint8Array, not whatever the decoder returns on this platform:
		// the seed crosses into wasm, and a Buffer there is a surprise waiting
		// for a reader.
		return new Uint8Array(base64url.decode(opening));
	} catch {
		return undefined;
	}
}

/**
 * The secret seed stored with a credential: the opening of the commitment at
 * `path`, or `undefined` when the credential carries none.
 *
 * This is the reader the proving path uses. It does not re-verify the
 * commitment: that happened at receipt, which is the only moment the wallet can
 * tell a wrong seed from a wrong credential and say so to the user.
 */
export function secretSeedOf(
	metadata: readonly StoredMetadataEntry[] | undefined,
	path: readonly string[],
): Uint8Array | undefined {
	for (const entry of metadata ?? []) {
		if (entry.type !== HASH_COMMITMENT || !isObject(entry.value)) continue;
		const stored = entry.value;
		if (
			!Array.isArray(stored.path) ||
			stored.path.length !== path.length ||
			stored.path.some((segment, index) => segment !== path[index])
		) {
			continue;
		}
		if (typeof stored.opening !== 'string') continue;
		return openingBytes(stored.opening);
	}
	return undefined;
}
