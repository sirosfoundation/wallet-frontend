/**
 * Which of the wallet's credentials can answer a `zkp_req` query.
 *
 * The `dcql` library parses neither `_req` nor `_req_sets`, so a `zkp_req`
 * credential query never reaches a match through it. This module is the way
 * around: the presenter wasm reads the query (`reviewZkpReqRequest` — the one
 * implementation of `zkp_req` the wallet has) and judges the credential
 * (`credentialUsable`), and what is left here is the type comparison, which is
 * two fields and needs no protocol implementation.
 *
 * A `zkp_req` query names an ordinary mdoc or SD-JWT VC by its SOURCE format:
 * the credential is normal, only the presentation is a proof. So the match is a
 * type match, and nothing is read out of the credential — the functions in
 * `_req` are evaluated inside the proof, never disclosed from it.
 */

import type { DcqlQuery } from 'dcql';
import type { CredentialsMatchedResult } from '@/lib/services/CredentialMatchingService';
import type { ExtendedVcEntity } from '@/context/CredentialsContext';
import { shapeCredential } from '@/lib/services/CredentialMatchingService';
import { logger } from '@/logger';
import { zkpReqQueriesOf } from './zkp-req-facts';

/** A match, in the shape the conformant-credentials map is built from. */
export interface ZkpReqMatch {
	input_descriptor_id: string;
	/** The batch, as the ordinary matcher reports it: the selection picks an instance. */
	credential_id: string;
}

/** Why a `zkp_req` query could not be answered. */
export interface ZkpReqMatchRefusal {
	queryId: string;
	/** The presenter's code for a request it refused, else why nothing matched. */
	code: string;
}

/** Reads the wasm review's verdict. */
function refusalCodeOf(verdict: unknown): string | null {
	if (!verdict || typeof verdict !== 'object') return 'review_unavailable';
	const error = (verdict as { error?: unknown }).error;
	return typeof error === 'string' ? error : null;
}

/** The review's refusal code, with a review that could not be made counting as one. */
async function reviewRefusal(
	review: (query: unknown, clientMetadata: unknown) => Promise<unknown>,
	query: Record<string, unknown>,
	clientMetadata: unknown,
): Promise<string | null> {
	try {
		return refusalCodeOf(await review(query, clientMetadata));
	} catch (error) {
		logger.warn(`[zkp] the request could not be reviewed: ${String(error)}`);
		return 'review_unavailable';
	}
}

/** The usability verdict, or `null` where none could be obtained (fail-open). */
async function usableVerdict(
	credentialUsable:
		| ((credential: string) => Promise<{ usable: boolean; code: string } | null>)
		| undefined,
	credential: string,
): Promise<{ usable: boolean; code: string } | null> {
	if (!credentialUsable) return null;
	try {
		return await credentialUsable(credential);
	} catch (error) {
		logger.warn(`[zkp] a credential could not be judged: ${String(error)}`);
		return null;
	}
}

/**
 * Whether a credential is of the type the query's `meta` names.
 *
 * A source format this version does not define matches nothing: the query stays
 * valid — a later profile may define it — and the wallet holds nothing known to
 * answer it.
 */
export function credentialAnswersZkpReq(
	query: Record<string, unknown>,
	credential: ExtendedVcEntity,
): boolean {
	const meta = query.meta;
	if (!meta || typeof meta !== 'object') return false;
	const { source_format: sourceFormat, doctype_value: doctype, vct_values: vctValues } =
		meta as { source_format?: unknown; doctype_value?: unknown; vct_values?: unknown };

	const shaped = shapeCredential(credential) as
		| { credential_format?: string; doctype?: string; vct?: string }
		| null;
	if (!shaped) return false;

	if (sourceFormat === 'mso_mdoc') {
		return shaped.credential_format === 'mso_mdoc' && shaped.doctype === doctype;
	}

	if (sourceFormat === 'dc+sd-jwt') {
		return (
			(shaped.credential_format === 'dc+sd-jwt' || shaped.credential_format === 'vc+sd-jwt') &&
			Array.isArray(vctValues) &&
			typeof shaped.vct === 'string' &&
			vctValues.includes(shaped.vct)
		);
	}

	return false;
}

/**
 * The matches for every `zkp_req` query in `dcqlQuery`.
 *
 * `review` and `credentialUsable` are the presenter's; without a presenter
 * there is nothing to match for, because nothing could prove the answer
 * anyway, and the caller is told so per query rather than left with an empty
 * result it cannot explain.
 */
export async function matchZkpReqCredentials({
	dcqlQuery,
	credentials,
	clientMetadata,
	review,
	credentialUsable,
}: {
	dcqlQuery: unknown;
	credentials: readonly ExtendedVcEntity[];
	clientMetadata: unknown;
	review: (query: unknown, clientMetadata: unknown) => Promise<unknown>;
	credentialUsable?: (
		credential: string,
	) => Promise<{ usable: boolean; code: string } | null>;
}): Promise<{ matches: ZkpReqMatch[]; refusals: ZkpReqMatchRefusal[] }> {
	const matches: ZkpReqMatch[] = [];
	const refusals: ZkpReqMatchRefusal[] = [];

	for (const { queryId, query } of zkpReqQueriesOf(dcqlQuery)) {
		// The request is judged before the wallet is searched: a query that
		// breaks a rule of the protocol is refused with that rule's code, which
		// is what the verifier is told.
		//
		// A review that cannot be made at all - a presenter older than this
		// wallet, a module that failed to load - is a refusal too. A matcher's
		// answer is which queries can be answered; throwing into the flow turns
		// "this request cannot be answered" into "something went wrong".
		const refusal = await reviewRefusal(review, query, clientMetadata);
		if (refusal) {
			refusals.push({ queryId, code: refusal });
			continue;
		}

		const answering = credentials.filter((credential) =>
			credentialAnswersZkpReq(query, credential),
		);

		const usable: ExtendedVcEntity[] = [];
		for (const credential of answering) {
			// The presenter's own filter (form, issuer signature, validity), so
			// an attestation that could never prove does not reach the consent.
			// It fails open: a verdict it cannot give - including one it could
			// not be asked for - is not a reason to hide a credential the user
			// holds.
			const verdict = await usableVerdict(credentialUsable, credential.data);
			if (verdict?.usable === false) {
				logger.info(`[zkp] a credential cannot present: ${verdict.code}`);
				continue;
			}
			usable.push(credential);
		}

		if (usable.length === 0) {
			refusals.push({ queryId, code: 'no_matching_credentials' });
			continue;
		}

		for (const credential of usable) {
			matches.push({
				input_descriptor_id: queryId,
				credential_id: String(credential.batchId),
			});
		}
	}

	return { matches, refusals };
}

/**
 * The query without its `zkp_req` entries, for the `dcql` library: it cannot
 * parse them, and handing it one makes it fail over the whole request rather
 * than over the entry it cannot read.
 */
export function withoutZkpReqQueries(dcqlQuery: DcqlQuery.Input): DcqlQuery.Input {
	const zkpIds = new Set(zkpReqQueriesOf(dcqlQuery).map((entry) => entry.queryId));
	if (zkpIds.size === 0) return dcqlQuery;

	return {
		...dcqlQuery,
		credentials: dcqlQuery.credentials.filter((credential) => !zkpIds.has(credential.id)),
		// `credential_sets` may name an entry that is gone; the library reads a
		// set naming an unknown id as unsatisfiable, which is the wrong answer
		// when the entry is one this wallet matched elsewhere.
		...(('credential_sets' in dcqlQuery) ? { credential_sets: undefined } : {}),
	} as DcqlQuery.Input;
}

/**
 * The no-match result, with what the `zkp_req` queries refused with. The
 * library's own reason stands when it has one; otherwise the codes say which
 * query could not be answered and why, which is the only thing a user or a log
 * can act on.
 */
export function withZkpRefusals(
	matchResult: CredentialsMatchedResult,
	refusals: ZkpReqMatchRefusal[],
): CredentialsMatchedResult {
	if (refusals.length === 0) return matchResult;

	const said = refusals.map(({ queryId, code }) => `${queryId}: ${code}`).join(', ');
	return {
		...matchResult,
		no_match_reason: matchResult.no_match_reason
			? `${matchResult.no_match_reason}; ${said}`
			: `No credential can answer this zero-knowledge request (${said})`,
	};
}
