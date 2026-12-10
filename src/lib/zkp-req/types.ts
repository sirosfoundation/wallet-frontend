/**
 * The `zkp_req` Credential Query, as draft 0.1 defines it.
 *
 * A `zkp_req` query asks the wallet to *prove* something about a credential
 * rather than to disclose claims from it, so it carries `_req` (the functions
 * the verifier wants evaluated) and `_req_sets` (the combinations it will
 * accept) in place of DCQL's `claims`. The `dcql` library parses neither, which
 * is why this module exists.
 *
 * Spec: `siros-wallet-core/docs/zkp_req_request.md`, Sections 1.1, 1.2, 2, 2.1.
 */

/** `meta.source_format` and the type member DCQL defines for it (Section 1.1). */
export type ZkpReqCredentialType =
	| { sourceFormat: 'mso_mdoc'; doctype: string }
	| { sourceFormat: 'dc+sd-jwt'; vctValues: string[] }
	| { sourceFormat: 'jwt_vc_json' | 'ldp_vc'; typeValues: string[][] }
	/**
	 * A source format this version does not define. The query stays valid —
	 * a later profile may define it — and no credential of ours answers it.
	 */
	| { sourceFormat: string; meta: Record<string, unknown> };

/** One entry of `_req`: a function the verifier asks to have evaluated. */
export interface ZkpReqItem {
	/** `fn_id`, e.g. `pseudonym` or `age_check`. Non-empty. */
	fnId: string;
	/** `params`, opaque here: the catalogue, not the protocol, judges them. */
	params: Record<string, unknown>;
	/** `return`, the handle the response carries the result under. Unique. */
	returnHandle?: string;
}

/** A parsed, well-formed `zkp_req` query. */
export interface ZkpReqQuery {
	/** `id`, the DCQL Credential Query id. */
	id: string;
	credentialType: ZkpReqCredentialType;
	/** `_req`, in order. An item's index identifies it. */
	items: ZkpReqItem[];
	/**
	 * The combinations the verifier accepts, in its order of preference, each
	 * as `_req` indexes. A query without `_req_sets` has one option holding
	 * every item.
	 */
	options: number[][];
	/** Whether the query carried `_req_sets`. */
	hasReqSets: boolean;
}

/**
 * The verifier's `client_metadata.vp_formats_supported.zkp_req` (Section 1.2):
 * the proof backends and systems it will accept. Both are required.
 */
export interface ZkpFormats {
	proofBackends: string[];
	systems: string[];
}

/**
 * Why a request was refused. `code` is what the wallet sends the verifier
 * (`zkp_req`, Section 5); `item` and `option` name the offending position when
 * the rule has one.
 */
export interface ZkpReqRefusal {
	code: string;
	item?: number;
	option?: number;
}

/**
 * The outcome of reviewing a request.
 *
 * The discriminant is a string rather than a boolean because this project
 * compiles with `strict: false`, and without `strictNullChecks` TypeScript
 * does not narrow a union on a boolean literal — `if (review.valid)` would
 * leave the union intact and every field access would fail to type.
 */
export type ZkpReqReview =
	| { outcome: 'valid'; query: ZkpReqQuery; formats: ZkpFormats }
	| { outcome: 'refused'; refusal: ZkpReqRefusal };
