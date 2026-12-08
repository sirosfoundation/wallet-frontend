import { describe, expect, it } from 'vitest';
import { reviewZkpReqRequest } from './reviewRequest';
import {
	credentialAnswers,
	matchZkpReqQuery,
	type ZkpReqCandidate,
} from './matchCredentials';
import type { ZkpReqQuery } from './types';

const CLIENT_METADATA = {
	vp_formats_supported: {
		zkp_req: {
			proof_backend_values: ['longfellow-libzk-v1'],
			system_id_values: ['nym_auth-longfellow-mdoc-1'],
		},
	},
};

/** The reviewed query for a `meta`, which every case here starts from. */
function queryFor(meta: Record<string, unknown>): ZkpReqQuery {
	const review = reviewZkpReqRequest(
		{
			id: 'nym_attestation',
			format: 'zkp_req',
			meta,
			_req: [{ fn_id: 'pseudonym', return: 'nym', params: {} }],
		},
		CLIENT_METADATA,
	);
	if (review.outcome !== 'valid') {
		throw new Error(`the fixture query is invalid: ${review.refusal.code}`);
	}
	return review.query;
}

const nymAuth: ZkpReqCandidate = {
	credentialId: 'c1',
	format: 'mso_mdoc',
	doctype: 'eu.europa.ec.eudi.nym_auth.1',
};
const mdl: ZkpReqCandidate = {
	credentialId: 'c2',
	format: 'mso_mdoc',
	doctype: 'org.iso.18013.5.1.mDL',
};
const pidSdJwt: ZkpReqCandidate = {
	credentialId: 'c3',
	format: 'dc+sd-jwt',
	vct: 'urn:eudi:pid:1',
};

describe('credentialAnswers', () => {
	it('matches an mdoc on its doctype', () => {
		const query = queryFor({
			source_format: 'mso_mdoc',
			doctype_value: 'eu.europa.ec.eudi.nym_auth.1',
		});

		expect(credentialAnswers(query, nymAuth)).toBe(true);
		expect(credentialAnswers(query, mdl)).toBe(false);
	});

	it('does not match a credential of another format with the same type name', () => {
		const query = queryFor({
			source_format: 'mso_mdoc',
			doctype_value: 'eu.europa.ec.eudi.nym_auth.1',
		});

		expect(
			credentialAnswers(query, {
				credentialId: 'c4',
				format: 'dc+sd-jwt',
				vct: 'eu.europa.ec.eudi.nym_auth.1',
			}),
		).toBe(false);
	});

	it('matches an SD-JWT VC on any of the vct values', () => {
		const query = queryFor({
			source_format: 'dc+sd-jwt',
			vct_values: ['urn:eudi:pid:1', 'urn:eudi:pid:2'],
		});

		expect(credentialAnswers(query, pidSdJwt)).toBe(true);
		expect(credentialAnswers(query, nymAuth)).toBe(false);
	});

	it('matches a W3C credential only when it holds every type of one list', () => {
		const query = queryFor({
			source_format: 'ldp_vc',
			type_values: [['VerifiableCredential', 'DiplomaCredential']],
		});
		const both = {
			credentialId: 'c5',
			format: 'ldp_vc',
			types: ['VerifiableCredential', 'DiplomaCredential'],
		};
		const one = { credentialId: 'c6', format: 'ldp_vc', types: ['VerifiableCredential'] };

		expect(credentialAnswers(query, both)).toBe(true);
		expect(credentialAnswers(query, one)).toBe(false);
	});

	// A later profile may define the format; we hold nothing that answers it,
	// and the query is still well-formed (see the review's own vectors).
	it('matches nothing for a source format this version does not define', () => {
		const query = queryFor({ source_format: 'application/vnd.example', foo: 'bar' });

		expect(matchZkpReqQuery(query, [nymAuth, mdl, pidSdJwt])).toEqual([]);
	});
});

describe('matchZkpReqQuery', () => {
	it('keeps the wallet’s order and drops the rest', () => {
		const query = queryFor({
			source_format: 'mso_mdoc',
			doctype_value: 'eu.europa.ec.eudi.nym_auth.1',
		});
		const second = { ...nymAuth, credentialId: 'c9' };

		expect(matchZkpReqQuery(query, [mdl, nymAuth, pidSdJwt, second])).toEqual([
			nymAuth,
			second,
		]);
	});
});
