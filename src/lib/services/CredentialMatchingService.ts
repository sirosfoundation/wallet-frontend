/**
 * Client-side Credential Matching Service
 *
 * Shapes local credentials into DcqlCredential format and delegates
 * matching to the dcql library. Supports both SD-JWT and mDOC formats.
 *
 * Privacy benefits:
 * - Only credential IDs and types are shared, not the full credentials
 * - Matching happens entirely on the client side
 * - Server only learns about credentials that match the request
 */

import { ExtendedVcEntity } from '@/context/CredentialsContext';
import { DcqlQuery, DcqlCredential, DcqlQueryResult } from 'dcql';
import { logger } from '@/logger';
import { isVcdm2Credential, toTypeArray } from 'wallet-common';
import { TokenStatus } from '@sirosfoundation/token-status-list';
import {
	decodeStoredMdoc,
	isUsedUp,
	mdocNameSpacesToClaims,
	resolveMdocIssuerSigned,
} from '@/lib/verifiable-credentials';

export interface CredentialMatch {
	input_descriptor_id: string;
	credential_id: string;
	format: string;
	vct?: string;
	available_claims?: string[];
}

export interface CredentialsMatchedResult {
	matches: CredentialMatch[];
	no_match_reason?: string;
	code?:
		| 'NO_MATCHING_CREDENTIALS'
		| 'INSUFFICIENT_CREDENTIALS'
		| 'CREDENTIAL_EXPIRED'
		| 'CREDENTIAL_REVOKED_OR_SUSPENDED'
		| 'CREDENTIAL_USED_UP';
	/** Types requested by query entries that nothing in the wallet satisfied. */
	missing_types?: string[];
}

/**
 * Match local credentials against a DCQL query using the dcql library.
 * Expired, revoked, suspended and used up credentials are never offered for presentation.
 */
export function matchCredentials(
	credentials: ExtendedVcEntity[],
	dcqlQuery: DcqlQuery.Input
): CredentialsMatchedResult {
	const notRevoked = credentials.filter((credential) => !TokenStatus.isBlocked(credential.status));
	const notExpired = notRevoked.filter((credential) => !credential.isExpired);
	const usable = notExpired.filter((credential) => !isUsedUp(credential));
	const result = runMatch(usable, dcqlQuery);
	if (result.matches.length > 0 || usable.length === credentials.length) {
		return result;
	}

	// Say why when only unusable credentials would have satisfied the request.
	if (notExpired.length > usable.length && runMatch(notExpired, dcqlQuery).matches.length > 0) {
		return { matches: [], code: 'CREDENTIAL_USED_UP', no_match_reason: 'Only used up credentials match the request' };
	}
	if (notRevoked.length > notExpired.length && runMatch(notRevoked, dcqlQuery).matches.length > 0) {
		return { matches: [], code: 'CREDENTIAL_EXPIRED', no_match_reason: 'Only expired credentials match the request' };
	}
	if (credentials.length > notRevoked.length && runMatch(credentials, dcqlQuery).matches.length > 0) {
		return { matches: [], code: 'CREDENTIAL_REVOKED_OR_SUSPENDED', no_match_reason: 'Only revoked or suspended credentials match the request' };
	}

	return result;
}

function runMatch(
	credentials: ExtendedVcEntity[],
	dcqlQuery: DcqlQuery.Input
): CredentialsMatchedResult {
	// 1. Shape all credentials
	const shaped: (DcqlCredential & { _batchId?: number })[] = [];
	const credentialMap: ExtendedVcEntity[] = []; // parallel array for mapping back

	for (const credential of credentials) {
		const shapedCredential = shapeCredential(credential);

		if (shapedCredential) {
			shaped.push(shapedCredential);
			credentialMap.push(credential);
		}
	}

	logShapedCredentials(dcqlQuery, shaped);

	if (shaped.length === 0) {
		logger.error('DCQL: no credentials could be shaped', {
			held: credentials.length,
			formats: credentials.map((c) => c.format),
			parsed: credentials.map((c) => Boolean(c.parsedCredential?.signedClaims)),
		});
		return { matches: [], no_match_reason: 'No credentials could be shaped for matching' };
	}

	// 2. Parse, validate, and run the query
	let result: DcqlQueryResult;
	try {
		const parsedQuery = DcqlQuery.parse(dcqlQuery);
		DcqlQuery.validate(parsedQuery);
		result = DcqlQuery.query(parsedQuery, shaped);
	} catch (e) {
		logger.error('DCQL query failed:', e);
		return { matches: [], no_match_reason: `DCQL query error: ${e instanceof Error ? e.message : String(e)}` };
	}

	// 3. Map results back to CredentialMatch format
	const { matches, unmatched } = collectMatches(dcqlQuery, result, shaped, credentialMap);

	if (!result.can_be_satisfied) {
		return unsatisfiedResult(dcqlQuery, matches, unmatched);
	}

	return { matches };
}

/**
 * Shaping and matching fail silently otherwise: the caller only sees a
 * generic selection error, with nothing saying which credential was
 * rejected or why. These make a failed match self-explanatory in the
 * console without having to reproduce it against a local build.
 */
function logShapedCredentials(
	dcqlQuery: DcqlQuery.Input,
	shaped: (DcqlCredential & { _batchId?: number })[],
): void {
	logger.debug('DCQL query requested:', JSON.stringify(dcqlQuery));
	logger.debug('DCQL shaped credentials:', shaped.map((c) => {
		const r = c as Record<string, unknown>;
		return {
			credential_format: r.credential_format,
			vct: r.vct,
			type: r.type,
			doctype: r.doctype,
			batchId: r._batchId,
		};
	}));
}

/**
 * Turn the dcql result back into CredentialMatch entries, keeping the query
 * entries that nothing satisfied so the caller can name what was missing.
 */
function collectMatches(
	dcqlQuery: DcqlQuery.Input,
	result: DcqlQueryResult,
	shaped: (DcqlCredential & { _batchId?: number })[],
	credentialMap: ExtendedVcEntity[],
): {
	matches: CredentialMatch[];
	unmatched: DcqlQuery.Input['credentials'][number][];
} {
	const matches: CredentialMatch[] = [];
	const unmatched: DcqlQuery.Input['credentials'][number][] = [];

	for (const credReq of dcqlQuery.credentials) {
		const match = result.credential_matches[credReq.id];
		if (!match?.success || !match.valid_credentials) {
			// Why a query id matched nothing is the single most useful thing
			// to know here, and dcql reports it per rejected credential.
			logger.error('DCQL: no credential satisfied query', {
				queryId: credReq.id,
				requestedFormat: (credReq as Record<string, unknown>).format,
				requestedMeta: (credReq as Record<string, unknown>).meta,
				issues: (match as Record<string, any> | undefined)?.failed_credentials?.map((f: any) => ({
					meta: f?.meta?.issues,
					claims: f?.claims?.issues,
				})),
			});
			unmatched.push(credReq);
			continue;
		}

		for (const vcMatch of match.valid_credentials) {
			const idx = vcMatch.input_credential_index;
			const credential = credentialMap[idx];
			const shapedCred = shaped[idx];

			matches.push({
				input_descriptor_id: credReq.id,
				credential_id: String(shapedCred._batchId ?? credential.credentialId),
				format: credential.format || 'vc+sd-jwt',
				vct: credential.parsedCredential?.signedClaims?.vct as string | undefined,
				available_claims: extractAvailableClaims(credential),
			});
		}
	}

	return { matches, unmatched };
}

/**
 * The query could not be satisfied: say whether nothing matched at all or
 * only part of the request, and name the missing types where that is useful.
 */
function unsatisfiedResult(
	dcqlQuery: DcqlQuery.Input,
	matches: CredentialMatch[],
	unmatched: DcqlQuery.Input['credentials'][number][],
): CredentialsMatchedResult {
	const base: CredentialsMatchedResult = matches.length > 0
		? { matches: [], code: 'INSUFFICIENT_CREDENTIALS', no_match_reason: 'Not all required credentials are available' }
		: { matches: [], code: 'NO_MATCHING_CREDENTIALS', no_match_reason: 'No credentials match DCQL query' };

	// With credential_sets, an unmatched entry may be an alternative the user does not need.
	const missing_types = dcqlQuery.credential_sets
		? []
		: [...new Set(unmatched.map(typeLabel).filter((type): type is string => !!type))];

	return missing_types.length > 0 ? { ...base, missing_types } : base;
}

/**
 * One label naming a DCQL credential query. `vct_values` and the outer
 * `type_values` array list alternatives, so only the first is used.
 */
function typeLabel(credReq: DcqlQuery.Input['credentials'][number]): string | undefined {
	const meta = (credReq as { meta?: Record<string, unknown> }).meta;

	const candidates: unknown[] = [
		Array.isArray(meta?.vct_values) ? meta.vct_values[0] : undefined,
		meta?.doctype_value,
		Array.isArray(meta?.type_values) ? w3cTypeLabel(meta.type_values[0]) : undefined,
	];

	return candidates.find((candidate): candidate is string => typeof candidate === 'string' && !!candidate);
}

const BASE_W3C_TYPES = new Set([
	'VerifiableCredential',
	'https://www.w3.org/2018/credentials#VerifiableCredential',
]);

// Every type in a `type_values` set is required and their order is not significant (OpenID4VP B.1.1).
function w3cTypeLabel(typeSet: unknown): string | undefined {
	if (!Array.isArray(typeSet)) {
		return undefined;
	}

	const types = typeSet.filter((type): type is string =>
		typeof type === 'string' && !!type && !BASE_W3C_TYPES.has(type)
	);

	return types.length > 0 ? types.join(' + ') : undefined;
}

/**
 * Shape an ExtendedVcEntity into a DcqlCredential for the dcql library.
 * Returns null if shaping fails (e.g., unparseable mDOC).
 *
 * Exported for direct unit testing of the mso_mdoc envelope-shape handling,
 * without needing to build a full DcqlQuery to exercise it via matchCredentials.
 */
export function shapeCredential(credential: ExtendedVcEntity): (DcqlCredential & { _batchId?: number }) | null {
	const format = credential.format || 'vc+sd-jwt';

	if (format === 'mso_mdoc') {
		try {
			const mdoc = decodeStoredMdoc(credential.data);
			const { docType, nameSpaces } = resolveMdocIssuerSigned(mdoc);

			return {
				credential_format: 'mso_mdoc',
				doctype: docType,
				namespaces: mdocNameSpacesToClaims(nameSpaces),
				cryptographic_holder_binding: true,
				_batchId: credential.batchId,
			} as DcqlCredential & { _batchId?: number };
		} catch (e) {
			logger.error('DCQL mDOC shaping error:', e);
			return null;
		}
	}


	// SD-JWT (vc+sd-jwt or dc+sd-jwt)
	const signedClaims = credential.parsedCredential?.signedClaims;
	if (!signedClaims) {
		return null;
	}

	// A W3C VCDM 2.0 credential carried in an SD-JWT is a different DCQL model
	// from an SD-JWT VC: it is identified by its `type` array and has no `vct`
	// at all, so shaping one the SD-JWT VC way produces an undefined `vct` that
	// matches nothing.
	//
	// The stored format cannot tell the two apart — the wallet records what the
	// issuer advertised, and both advertise `vc+sd-jwt` — so the payload
	// decides. `vcdm2+sd-jwt` is internal and never a wire value, so it is
	// mapped back to the identifier a verifier actually asks for.
	if (isVcdm2Credential(signedClaims)) {
		return {
			credential_format: format === 'vcdm2+sd-jwt' ? 'vc+sd-jwt' : format,
			type: toTypeArray((signedClaims as Record<string, unknown>).type),
			claims: signedClaims as Record<string, unknown>,
			cryptographic_holder_binding: true,
			_batchId: credential.batchId,
		} as DcqlCredential & { _batchId?: number };
	}

	return {
		credential_format: format as 'vc+sd-jwt' | 'dc+sd-jwt',
		vct: signedClaims.vct as string,
		claims: signedClaims as Record<string, unknown>,
		cryptographic_holder_binding: true,
		_batchId: credential.batchId,
	} as DcqlCredential & { _batchId?: number };
}

/**
 * Extract available claims from a credential for disclosure selection.
 */
export function extractAvailableClaims(credential: ExtendedVcEntity): string[] {
	const claims: string[] = [];
	const vcClaims = credential.parsedCredential?.signedClaims || {};
	extractClaimPaths(vcClaims, '', claims);
	return claims;
}

/**
 * Recursively extract claim paths from a claims object, ignoring certain reserved keys.
 */
function extractClaimPaths(
	obj: Record<string, unknown>,
	prefix: string,
	paths: string[]
): void {
	for (const [key, value] of Object.entries(obj)) {
		const path = prefix ? `${prefix}.${key}` : key;
		if (key.startsWith('_') || key === 'iss' || key === 'iat' || key === 'exp') {
			continue;
		}
		paths.push(path);
		if (value && typeof value === 'object' && !Array.isArray(value)) {
			extractClaimPaths(value as Record<string, unknown>, path, paths);
		}
	}
}

const CredentialMatchingService = {
	matchCredentials,
};

export default CredentialMatchingService;
