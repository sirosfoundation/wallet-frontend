import { describe, expect, it, vi } from 'vitest';
import { base64url } from 'jose';
import { cborEncode, DataItem } from '@auth0/mdl/lib/cbor';
import {
	credentialAnswersZkpReq,
	matchZkpReqCredentials,
	withoutZkpReqQueries,
	withZkpRefusals,
} from './zkp-req-matching';
import type { ExtendedVcEntity } from '@/context/CredentialsContext';
import type { CredentialsMatchedResult } from '@/lib/services/CredentialMatchingService';

vi.mock('@/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const NYM_AUTH = 'eu.europa.ec.eudi.nym_auth.1';
const MDL = 'org.iso.18013.5.1.mDL';

/**
 * A bare IssuerSigned whose MSO names the doctype, which is all shaping reads.
 * `salt` only makes two credentials of the same doctype different strings, so a
 * test can tell them apart by their bytes the way the presenter would.
 */
function mdoc(doctype: string, salt = 0): string {
	const issuerSigned = new Map<string, unknown>([
		['nameSpaces', new Map([[doctype, []]])],
		[
			'issuerAuth',
			[
				cborEncode(new Map([[1, -7]])),
				new Map(),
				cborEncode(DataItem.fromData(new Map([['docType', doctype]]))),
				new Uint8Array(64).fill(salt),
			],
		],
	]);
	return base64url.encode(cborEncode(issuerSigned));
}

function mdocCredential(doctype: string, batchId: number): ExtendedVcEntity {
	return {
		batchId,
		format: 'mso_mdoc',
		data: mdoc(doctype, batchId),
		credentialId: batchId * 10,
	} as unknown as ExtendedVcEntity;
}

function sdJwtCredential(vct: string, batchId: number): ExtendedVcEntity {
	return {
		batchId,
		format: 'dc+sd-jwt',
		data: 'header.payload.sig~',
		credentialId: batchId * 10,
		parsedCredential: { signedClaims: { vct } },
	} as unknown as ExtendedVcEntity;
}

function zkpQuery(meta: Record<string, unknown>, id = 'nym') {
	return { id, format: 'zkp_req', meta, _req: [{ fn_id: 'pseudonym', return: 'nym' }] };
}

const valid = vi.fn(async () => ({ valid: { options: [[0]], req_sets: false } }));
const clientMetadata = { vp_formats_supported: { zkp_req: { system_id_values: ['s-1'] } } };

describe('credentialAnswersZkpReq', () => {
	it('matches an mdoc on the doctype the query names', () => {
		const query = zkpQuery({ source_format: 'mso_mdoc', doctype_value: NYM_AUTH });

		expect(credentialAnswersZkpReq(query, mdocCredential(NYM_AUTH, 1))).toBe(true);
		expect(credentialAnswersZkpReq(query, mdocCredential(MDL, 2))).toBe(false);
	});

	it('matches an SD-JWT VC on any of the vct values', () => {
		const query = zkpQuery({
			source_format: 'dc+sd-jwt',
			vct_values: ['urn:eudi:nym:1', 'urn:eudi:nym:2'],
		});

		expect(credentialAnswersZkpReq(query, sdJwtCredential('urn:eudi:nym:2', 1))).toBe(true);
		expect(credentialAnswersZkpReq(query, sdJwtCredential('urn:eudi:pid:1', 2))).toBe(false);
	});

	it('does not match across formats, whatever the type is called', () => {
		const query = zkpQuery({ source_format: 'mso_mdoc', doctype_value: NYM_AUTH });

		expect(credentialAnswersZkpReq(query, sdJwtCredential(NYM_AUTH, 1))).toBe(false);
	});

	// A later profile may define the source format; the query is well-formed
	// and the wallet holds nothing known to answer it.
	it('matches nothing for a source format this version does not define', () => {
		const query = zkpQuery({ source_format: 'application/vnd.example' });

		expect(credentialAnswersZkpReq(query, mdocCredential(NYM_AUTH, 1))).toBe(false);
	});

	it('matches nothing when the query carries no meta', () => {
		expect(credentialAnswersZkpReq({ id: 'nym', format: 'zkp_req' }, mdocCredential(NYM_AUTH, 1))).toBe(false);
	});
});

describe('matchZkpReqCredentials', () => {
	const credentials = [
		mdocCredential(MDL, 1),
		mdocCredential(NYM_AUTH, 2),
		mdocCredential(NYM_AUTH, 3),
	];
	const dcqlQuery = {
		credentials: [
			{ id: 'pid', format: 'dc+sd-jwt' },
			zkpQuery({ source_format: 'mso_mdoc', doctype_value: NYM_AUTH }),
		],
	};

	it('names every credential of the type, by batch', async () => {
		const { matches, refusals } = await matchZkpReqCredentials({
			dcqlQuery,
			credentials,
			clientMetadata,
			review: valid,
		});

		expect(matches).toEqual([
			{ input_descriptor_id: 'nym', credential_id: '2' },
			{ input_descriptor_id: 'nym', credential_id: '3' },
		]);
		expect(refusals).toEqual([]);
	});

	it('leaves the ordinary queries alone', async () => {
		const { matches } = await matchZkpReqCredentials({
			dcqlQuery: { credentials: [{ id: 'pid', format: 'dc+sd-jwt' }] },
			credentials,
			clientMetadata,
			review: valid,
		});

		expect(matches).toEqual([]);
	});

	// The request is judged before the wallet is searched, and the code the
	// presenter refused with is what the verifier is told.
	it('refuses a query the presenter would not read', async () => {
		const review = vi.fn(async () => ({ error: 'item_member_unknown', item: 0 }));

		const { matches, refusals } = await matchZkpReqCredentials({
			dcqlQuery,
			credentials,
			clientMetadata,
			review,
		});

		expect(matches).toEqual([]);
		expect(refusals).toEqual([{ queryId: 'nym', code: 'item_member_unknown' }]);
	});

	it('says so when nothing the wallet holds answers the query', async () => {
		const { matches, refusals } = await matchZkpReqCredentials({
			dcqlQuery,
			credentials: [mdocCredential(MDL, 1)],
			clientMetadata,
			review: valid,
		});

		expect(matches).toEqual([]);
		expect(refusals).toEqual([{ queryId: 'nym', code: 'no_matching_credentials' }]);
	});

	// The presenter's own filter: an attestation that could never prove should
	// not reach the consent.
	it('drops a credential the presenter says cannot present', async () => {
		const credentialUsable = vi.fn(async (credential: string) =>
			credential === credentials[1].data
				? { usable: false, code: 'credential_expired' }
				: { usable: true, code: '' },
		);

		const { matches } = await matchZkpReqCredentials({
			dcqlQuery,
			credentials,
			clientMetadata,
			review: valid,
			credentialUsable,
		});

		expect(matches).toEqual([{ input_descriptor_id: 'nym', credential_id: '3' }]);
	});

	// Fail-open: a verdict the presenter cannot give is not a reason to hide a
	// credential the user holds.
	it('keeps a credential the presenter cannot judge', async () => {
		const { matches } = await matchZkpReqCredentials({
			dcqlQuery,
			credentials: [mdocCredential(NYM_AUTH, 2)],
			clientMetadata,
			review: valid,
			credentialUsable: async () => null,
		});

		expect(matches).toEqual([{ input_descriptor_id: 'nym', credential_id: '2' }]);
	});

	it('judges each zkp_req query on its own', async () => {
		const review = vi.fn(async (query: unknown) =>
			(query as { id: string }).id === 'nym'
				? { valid: { options: [[0]], req_sets: false } }
				: { error: 'format_not_zkp_req' },
		);

		const { matches, refusals } = await matchZkpReqCredentials({
			dcqlQuery: {
				credentials: [
					zkpQuery({ source_format: 'mso_mdoc', doctype_value: NYM_AUTH }, 'nym'),
					zkpQuery({ source_format: 'mso_mdoc', doctype_value: NYM_AUTH }, 'other'),
				],
			},
			credentials,
			clientMetadata,
			review,
		});

		expect(matches.map((m) => m.input_descriptor_id)).toEqual(['nym', 'nym']);
		expect(refusals).toEqual([{ queryId: 'other', code: 'format_not_zkp_req' }]);
	});

	// A presenter older than this wallet, or a module that failed to load. The
	// matcher's answer is which queries can be answered; throwing into the flow
	// would turn "this request cannot be answered" into "something went wrong".
	it('refuses a query whose review could not be made at all', async () => {
		const { matches, refusals } = await matchZkpReqCredentials({
			dcqlQuery,
			credentials,
			clientMetadata,
			review: async () => {
				throw new Error('the presenter module serves no reviewZkpReqRequest');
			},
		});

		expect(matches).toEqual([]);
		expect(refusals).toEqual([{ queryId: 'nym', code: 'review_unavailable' }]);
	});

	// Fail-open, for the same reason the verdict it cannot give fails open: a
	// question that could not be asked is not an answer about the credential.
	it('keeps a credential whose usability could not be asked about', async () => {
		const { matches } = await matchZkpReqCredentials({
			dcqlQuery,
			credentials: [mdocCredential(NYM_AUTH, 2)],
			clientMetadata,
			review: valid,
			credentialUsable: async () => {
				throw new Error('the presenter module serves no credentialUsable');
			},
		});

		expect(matches).toEqual([{ input_descriptor_id: 'nym', credential_id: '2' }]);
	});

	it('reports a review it could not read at all', async () => {
		const { refusals } = await matchZkpReqCredentials({
			dcqlQuery,
			credentials,
			clientMetadata,
			review: async () => undefined,
		});

		expect(refusals).toEqual([{ queryId: 'nym', code: 'review_unavailable' }]);
	});
});

describe('withoutZkpReqQueries', () => {
	it('leaves a query with no zkp_req entry untouched', () => {
		const dcqlQuery = { credentials: [{ id: 'pid', format: 'dc+sd-jwt' }] } as never;

		expect(withoutZkpReqQueries(dcqlQuery)).toBe(dcqlQuery);
	});

	it('drops the zkp_req entries and keeps the rest', () => {
		const dcqlQuery = {
			credentials: [
				{ id: 'pid', format: 'dc+sd-jwt' },
				zkpQuery({ source_format: 'mso_mdoc', doctype_value: NYM_AUTH }),
			],
		} as never;

		expect(withoutZkpReqQueries(dcqlQuery).credentials).toEqual([
			{ id: 'pid', format: 'dc+sd-jwt' },
		]);
	});

	// A set naming an entry that is gone reads as unsatisfiable, which is the
	// wrong answer when the entry is one the wallet matched by another route.
	it('drops credential_sets, which may name an entry it removed', () => {
		const dcqlQuery = {
			credentials: [
				{ id: 'pid', format: 'dc+sd-jwt' },
				zkpQuery({ source_format: 'mso_mdoc', doctype_value: NYM_AUTH }),
			],
			credential_sets: [{ options: [['pid', 'nym']] }],
		} as never;

		expect(withoutZkpReqQueries(dcqlQuery).credential_sets).toBeUndefined();
	});
});

describe('withZkpRefusals', () => {
	const noMatch: CredentialsMatchedResult = {
		matches: [],
		code: 'NO_MATCHING_CREDENTIALS',
	};

	it('says nothing more when there was nothing to refuse', () => {
		expect(withZkpRefusals(noMatch, [])).toBe(noMatch);
	});

	it('names the query and the code when the library had no reason of its own', () => {
		const result = withZkpRefusals(noMatch, [{ queryId: 'nym', code: 'no_presenter' }]);

		expect(result.no_match_reason).toBe(
			'No credential can answer this zero-knowledge request (nym: no_presenter)',
		);
	});

	it('keeps the library reason and adds its own', () => {
		const result = withZkpRefusals(
			{ ...noMatch, no_match_reason: 'No credentials match DCQL query' },
			[{ queryId: 'nym', code: 'no_matching_credentials' }],
		);

		expect(result.no_match_reason).toBe(
			'No credentials match DCQL query; nym: no_matching_credentials',
		);
	});
});
