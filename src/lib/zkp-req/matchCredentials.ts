/**
 * Which of the wallet's credentials a `zkp_req` query can be answered with.
 *
 * A `zkp_req` query names the credential by its SOURCE format and that
 * format's type member (`meta.source_format` plus `doctype_value`,
 * `vct_values` or `type_values`) — the credential is an ordinary mdoc or
 * SD-JWT VC; only the presentation is a proof. So the match is a type match,
 * and nothing is read out of the credential: the functions in `_req` are
 * evaluated against it inside the proof, never disclosed from it.
 *
 * Whether a matched credential can actually be proven with — whether a system
 * the verifier accepts supports the query's functions, and whether the record
 * carries the seed the proof opens — is the proving step's answer, not this
 * one. A credential named here may still refuse there.
 */

import type { ZkpReqQuery } from './types';

/**
 * What a match needs to know about a stored credential: enough to compare it
 * against `meta`, no claims.
 */
export interface ZkpReqCandidate {
	credentialId: string;
	/** The credential's own format, e.g. `mso_mdoc` or `dc+sd-jwt`. */
	format: string;
	/** mdoc: the doctype of its MSO. */
	doctype?: string;
	/** SD-JWT VC: its `vct`. */
	vct?: string;
	/** W3C: its `type` array. */
	types?: string[];
}

/**
 * The claims of a nym_auth attestation that no request may disclose, whatever
 * format it asks through (`zkp_req`, non-disclosure). They are the proof's
 * inputs: revealing one would undo the pseudonym.
 *
 * Exported so the ordinary DCQL path can refuse a query that names one — a
 * rule that belongs there, not here, because `zkp_req` discloses nothing.
 */
export const NYM_AUTH_UNDISCLOSABLE_CLAIMS = [
	'ssc',
	'psc',
	'secret_seed',
	'birth_date',
];

/** The nym_auth attestation doctypes, whose claims the rule above covers. */
export const NYM_AUTH_DOCTYPES = [
	'eu.europa.ec.eudi.nym_auth.1',
	'eu.europa.ec.eudi.nym_auth.bbs.1',
];

/** Whether one credential answers the query's `meta`. */
export function credentialAnswers(
	query: ZkpReqQuery,
	candidate: ZkpReqCandidate,
): boolean {
	const type = query.credentialType;
	if (candidate.format !== type.sourceFormat) return false;

	if ('doctype' in type) return candidate.doctype === type.doctype;
	if ('vctValues' in type) {
		return candidate.vct !== undefined && type.vctValues.includes(candidate.vct);
	}
	if ('typeValues' in type) {
		const held = new Set(candidate.types ?? []);
		// Each inner list is one acceptable type combination; the credential
		// answers when it holds every member of any one of them.
		return type.typeValues.some((list) => list.every((t) => held.has(t)));
	}

	// A source format this version does not define: the query is well-formed,
	// and nothing we hold is known to answer it.
	return false;
}

/**
 * The credentials that answer the query, in the order they were given.
 */
export function matchZkpReqQuery(
	query: ZkpReqQuery,
	candidates: readonly ZkpReqCandidate[],
): ZkpReqCandidate[] {
	return candidates.filter((candidate) => credentialAnswers(query, candidate));
}
