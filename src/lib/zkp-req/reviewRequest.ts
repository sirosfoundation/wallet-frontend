/**
 * Reading a `zkp_req` Credential Query, per draft 0.1.
 *
 * The order of the checks is the order the rules are written in, because the
 * refused code is the FIRST rule a query breaks and the verifier is told which
 * one: DCQL's own rules (OpenID4VP 1.0, Section 6) before `zkp_req`'s
 * (Sections 1.1, 2, 2.1), and the verifier's `client_metadata` last.
 *
 * This is deliberately not a DCQL implementation. It is the subset DCQL applies
 * to a Credential Query, enough to produce the same refusal as the reference
 * implementation for a `zkp_req` query; the `dcql` library keeps every other
 * format. The two are held together by the reference vectors in `__vectors__`.
 */

import type {
	ZkpFormats,
	ZkpReqCredentialType,
	ZkpReqItem,
	ZkpReqRefusal,
	ZkpReqReview,
} from './types';

const FORMAT = 'zkp_req';

/** `_req` item members; anything else is an unknown member (Section 2). */
const ITEM_MEMBERS = ['fn_id', 'params', 'return'];

/** An identifier is ASCII letters, digits, `_` and `-` (OpenID4VP 1.0, §6.1). */
const IDENTIFIER = /^[A-Za-z0-9_-]+$/;

function refuse(code: string, at?: { item?: number; option?: number }): ZkpReqReview {
	return { outcome: 'refused', refusal: { code, ...at } };
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Reviews a Credential Query and the verifier's `client_metadata`.
 *
 * `query` and `clientMetadata` are the parsed JSON. Text that is not JSON reads
 * as `null`, which is what the reference harness does: a query that is no
 * object is `dcql_malformed`, and absent metadata is `formats_missing`.
 */
export function reviewZkpReqRequest(
	query: unknown,
	clientMetadata: unknown,
): ZkpReqReview {
	// ── DCQL: the Credential Query's own shape (OpenID4VP 1.0, Section 6) ──
	if (!isObject(query)) return refuse('dcql_malformed');

	if (typeof query.id !== 'string') return refuse('dcql_malformed');
	if (query.id === '') return refuse('query_id_empty');
	if (!IDENTIFIER.test(query.id)) return refuse('query_id_character');

	if (typeof query.format !== 'string') return refuse('dcql_malformed');
	if (!isObject(query.meta)) return refuse('dcql_malformed');

	// `claims` is an array of claims queries; `claim_sets` names them, so it
	// cannot stand alone. A `zkp_req` query carries neither (Section 1.1), but
	// DCQL judges their shape before this profile judges their presence.
	const hasClaims = query.claims !== undefined;
	if (hasClaims) {
		if (!Array.isArray(query.claims) || query.claims.length === 0) {
			return refuse('dcql_malformed');
		}
		if (query.claims.some((claim) => !isObject(claim))) {
			return refuse('dcql_malformed');
		}
	} else if (query.claim_sets !== undefined) {
		return refuse('claim_sets_without_claims');
	}

	if (
		query.require_cryptographic_holder_binding !== undefined &&
		typeof query.require_cryptographic_holder_binding !== 'boolean'
	) {
		return refuse('dcql_malformed');
	}

	// ── zkp_req, Section 1.1 ────────────────────────────────────────────────
	if (query.format !== FORMAT) return refuse('format_not_zkp_req');
	if (hasClaims) return refuse('claims_present');

	const credentialType = readCredentialType(query.meta);
	if ('code' in credentialType) return { outcome: 'refused', refusal: credentialType };

	// ── zkp_req, Section 2: `_req` ──────────────────────────────────────────
	const items = readItems(query._req);
	if (!Array.isArray(items)) return { outcome: 'refused', refusal: items };

	// ── zkp_req, Section 2.1: `_req_sets` ───────────────────────────────────
	const options = readOptions(query._req_sets, items.length);
	if (!Array.isArray(options)) return { outcome: 'refused', refusal: options };

	// ── zkp_req, Section 1.2: what the verifier accepts ─────────────────────
	const formats = readFormats(clientMetadata);
	if ('code' in formats) return { outcome: 'refused', refusal: formats };

	return {
		outcome: 'valid',
		query: {
			id: query.id,
			credentialType,
			items,
			options,
			hasReqSets: query._req_sets !== undefined,
		},
		formats,
	};
}

/**
 * `meta`, read for the source format and the type member DCQL defines for it.
 *
 * A source format this version does not define is not an error: a later
 * profile may define it, and no credential of ours answers it meanwhile.
 */
function readCredentialType(
	meta: Record<string, unknown>,
): ZkpReqCredentialType | ZkpReqRefusal {
	const sourceFormat = meta.source_format;
	if (typeof sourceFormat !== 'string' || sourceFormat === '') {
		return { code: 'source_format_invalid' };
	}

	switch (sourceFormat) {
		case 'mso_mdoc': {
			const doctype = meta.doctype_value;
			if (typeof doctype !== 'string') return { code: 'type_value_invalid' };
			return { sourceFormat, doctype };
		}
		case 'dc+sd-jwt': {
			const vctValues = nonEmptyStrings(meta.vct_values);
			if (!vctValues) return { code: 'type_value_invalid' };
			return { sourceFormat, vctValues };
		}
		case 'jwt_vc_json':
		case 'ldp_vc': {
			const typeValues = typeValueLists(meta.type_values);
			if (!typeValues) return { code: 'type_value_invalid' };
			return { sourceFormat, typeValues };
		}
		default:
			return { sourceFormat, meta };
	}
}

/** A non-empty array of non-empty strings, or `null` when it is not one. */
function nonEmptyStrings(value: unknown): string[] | null {
	if (!Array.isArray(value) || value.length === 0) return null;
	if (value.some((v) => typeof v !== 'string' || v === '')) return null;
	return value as string[];
}

/** `type_values`: a non-empty array of non-empty arrays of strings. */
function typeValueLists(value: unknown): string[][] | null {
	if (!Array.isArray(value) || value.length === 0) return null;
	const lists = value.map(nonEmptyStrings);
	return lists.every((list): list is string[] => list !== null) ? lists : null;
}

/** `_req`: a non-empty array of items, each judged in order. */
function readItems(req: unknown): ZkpReqItem[] | ZkpReqRefusal {
	if (!Array.isArray(req) || req.length === 0) return { code: 'req_invalid' };

	const items: ZkpReqItem[] = [];
	for (const [item, entry] of req.entries()) {
		const read = readItem(entry, item);
		if ('code' in read) return read;
		// A handle names one result, so two items cannot claim the same one.
		if (
			read.returnHandle !== undefined &&
			items.some((seen) => seen.returnHandle === read.returnHandle)
		) {
			return { code: 'return_repeated', item };
		}
		items.push(read);
	}
	return items;
}

function readItem(entry: unknown, item: number): ZkpReqItem | ZkpReqRefusal {
	if (!isObject(entry)) return { code: 'item_not_object', item };
	if (Object.keys(entry).some((key) => !ITEM_MEMBERS.includes(key))) {
		return { code: 'item_member_unknown', item };
	}

	const fnId = entry.fn_id;
	if (typeof fnId !== 'string' || fnId === '') {
		return { code: 'fn_id_invalid', item };
	}

	let params: Record<string, unknown> = {};
	if (entry.params !== undefined) {
		if (!isObject(entry.params)) return { code: 'params_not_object', item };
		params = entry.params;
	}

	if (entry.return === undefined) return { fnId, params };
	if (typeof entry.return !== 'string' || !IDENTIFIER.test(entry.return)) {
		return { code: 'return_invalid', item };
	}
	return { fnId, params, returnHandle: entry.return };
}

/**
 * `_req_sets`: the options, in the verifier's order. Absent, the query has one
 * option holding every item — the whole `_req` or nothing.
 */
function readOptions(sets: unknown, items: number): number[][] | ZkpReqRefusal {
	if (sets === undefined) return [Array.from({ length: items }, (_, i) => i)];
	if (!Array.isArray(sets) || sets.length === 0) return { code: 'req_sets_invalid' };

	const options: number[][] = [];
	for (const [option, set] of sets.entries()) {
		if (!Array.isArray(set) || set.length === 0) {
			return { code: 'option_invalid', option };
		}
		const indexes: number[] = [];
		for (const entry of set) {
			if (!Number.isInteger(entry) || (entry as number) < 0 || (entry as number) >= items) {
				return { code: 'option_invalid', option };
			}
			if (indexes.includes(entry as number)) {
				return { code: 'option_invalid', option };
			}
			indexes.push(entry as number);
		}
		options.push(indexes);
	}
	return options;
}

/**
 * `client_metadata.vp_formats_supported.zkp_req` (Section 1.2). Both lists are
 * required: without them the wallet cannot tell which system to prove with.
 */
function readFormats(clientMetadata: unknown): ZkpFormats | ZkpReqRefusal {
	const formats = isObject(clientMetadata)
		? (clientMetadata.vp_formats_supported as unknown)
		: undefined;
	const entry = isObject(formats) ? formats[FORMAT] : undefined;
	if (!isObject(entry)) return { code: 'formats_missing' };

	// The deployed verifier config names the member `proof_system_values` (the
	// draft-era spelling) where the rulebook says `proof_backend_values`; the
	// reference implementation accepts both, the spec spelling winning.
	const proofBackends = nonEmptyStrings(
		entry.proof_backend_values ?? entry.proof_system_values,
	);
	if (!proofBackends) return { code: 'proof_backend_values_invalid' };

	const systems = nonEmptyStrings(entry.system_id_values);
	if (!systems) return { code: 'system_id_values_invalid' };

	return { proofBackends, systems };
}
