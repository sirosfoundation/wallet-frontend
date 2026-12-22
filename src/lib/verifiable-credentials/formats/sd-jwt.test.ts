import { describe, expect, it } from 'vitest';
import { getSdJwtUserClaims } from './sd-jwt';

describe('getSdJwtUserClaims', () => {
	it('drops every registered technical claim', () => {
		expect(getSdJwtUserClaims({
			iss: 'https://issuer.example.com',
			sub: 'subject',
			aud: 'wallet',
			iat: 1000,
			nbf: 1000,
			exp: 2000,
			jti: 'id',
			cnf: { jwk: {} },
			status: { status_list: { idx: 1, uri: 'https://status' } },
			vct: 'urn:eudi:pid:1',
			'vct#integrity': 'sha256-a',
			_sd: ['digest'],
			_sd_alg: 'sha-256',
		})).toEqual({});
	});

	it('keeps user claims, including nested ones, as they are', () => {
		const address = { street: 'Main St 1', city: 'Stockholm' };

		expect(getSdJwtUserClaims({
			iss: 'https://issuer.example.com',
			given_name: 'Alice',
			address,
			nationalities: ['SE'],
		})).toEqual({
			given_name: 'Alice',
			address,
			nationalities: ['SE'],
		});
	});

	it('only drops technical claims at the top level', () => {
		expect(getSdJwtUserClaims({
			address: { iss: 'kept', exp: 'kept' },
		})).toEqual({
			address: { iss: 'kept', exp: 'kept' },
		});
	});

	it('does not change its input', () => {
		const signedClaims = { iss: 'https://issuer.example.com', given_name: 'Alice' };

		getSdJwtUserClaims(signedClaims);

		expect(signedClaims).toEqual({ iss: 'https://issuer.example.com', given_name: 'Alice' });
	});
});
