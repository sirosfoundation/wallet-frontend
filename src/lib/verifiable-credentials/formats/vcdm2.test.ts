import { describe, expect, it } from 'vitest';
import { getJwtVcJsonUserClaims, getVcdm2UserClaims } from './vcdm2';

const holderJwk = { kty: 'EC', crv: 'P-256', x: 'abc', y: 'def' };

describe('getVcdm2UserClaims', () => {
	it('keeps only credentialSubject, under its own key', () => {
		expect(getVcdm2UserClaims({
			'@context': ['https://www.w3.org/ns/credentials/v2'],
			id: 'urn:uuid:1',
			type: ['VerifiableCredential'],
			issuer: 'https://issuer.example.com',
			validFrom: '2025-01-01T00:00:00Z',
			validUntil: '2026-01-01T00:00:00Z',
			credentialStatus: { id: 'https://status#1' },
			proof: { proofValue: 'a' },
			iss: 'https://issuer.example.com',
			iat: 1000,
			exp: 2000,
			cnf: { jwk: holderJwk },
			credentialSubject: { name: 'Alice' },
		})).toEqual({
			credentialSubject: { name: 'Alice' },
		});
	});

	it('keeps a credentialSubject that is a list', () => {
		const credentialSubject = [{ name: 'Alice' }, { name: 'Bob' }];

		expect(getVcdm2UserClaims({ credentialSubject })).toEqual({ credentialSubject });
	});

	it('returns nothing when there is no credentialSubject', () => {
		expect(getVcdm2UserClaims({ validFrom: '2025-01-01T00:00:00Z' })).toEqual({});
	});
});

describe('getJwtVcJsonUserClaims', () => {
	it('keeps only vc.credentialSubject, under its own keys', () => {
		expect(getJwtVcJsonUserClaims({
			iss: 'https://issuer.example.com',
			sub: 'did:example:alice',
			iat: 1000,
			exp: 2000,
			jti: 'id',
			vc: {
				'@context': ['https://www.w3.org/2018/credentials/v1'],
				type: ['VerifiableCredential'],
				issuanceDate: '2025-01-01T00:00:00Z',
				credentialSubject: { degree: 'BSc' },
			},
		})).toEqual({
			vc: { credentialSubject: { degree: 'BSc' } },
		});
	});

	it('returns nothing when vc is missing', () => {
		expect(getJwtVcJsonUserClaims({ iss: 'https://issuer.example.com' })).toEqual({});
	});

	it('returns nothing when vc has no credentialSubject', () => {
		expect(getJwtVcJsonUserClaims({ vc: { type: ['VerifiableCredential'] } })).toEqual({});
	});
});
