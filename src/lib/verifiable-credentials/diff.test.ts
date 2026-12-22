import { describe, expect, it } from 'vitest';
import { VerifiableCredentialFormat } from 'wallet-common';
import type { ParsedCredential } from 'wallet-common';
import { diffCredentials } from './diff';
import { DiffInput } from './types';

const PID_VCT = 'urn:eudi:pid:1';
const PID_DOCTYPE = 'eu.europa.ec.eudi.pid.1';
const ISSUER = 'https://issuer.example.com';

describe('diffCredentials', () => {
	describe('incompatible credentials', () => {
		it('rejects different formats', () => {
			const result = diffCredentials(
				sdJwt({ given_name: 'Alice' }),
				mdoc({ [PID_DOCTYPE]: { given_name: 'Alice' } }),
			);

			expect(result).toEqual({ ok: false, error: 'format-mismatch' });
		});

		it('reports a format mismatch before a type mismatch', () => {
			const result = diffCredentials(
				sdJwt({}, { vct: 'urn:a' }),
				sdJwt({}, { vct: 'urn:b', format: VerifiableCredentialFormat.VC_SDJWT }),
			);

			expect(result).toEqual({ ok: false, error: 'format-mismatch' });
		});

		it('rejects SD-JWT VCs with different vct', () => {
			const result = diffCredentials(
				sdJwt({ given_name: 'Alice' }, { vct: 'urn:eudi:pid:1' }),
				sdJwt({ given_name: 'Alice' }, { vct: 'urn:eudi:pid:2' }),
			);

			expect(result).toEqual({ ok: false, error: 'type-mismatch' });
		});

		it('rejects mdocs with different doctype', () => {
			const result = diffCredentials(
				mdoc({}, { doctype: 'org.iso.18013.5.1.mDL' }),
				mdoc({}, { doctype: PID_DOCTYPE }),
			);

			expect(result).toEqual({ ok: false, error: 'type-mismatch' });
		});

		it('rejects VCDM credentials with different types', () => {
			const result = diffCredentials(
				vcdm2({}, { type: ['VerifiableCredential', 'DiplomaCredential'] }),
				vcdm2({}, { type: ['VerifiableCredential', 'LicenseCredential'] }),
			);

			expect(result).toEqual({ ok: false, error: 'type-mismatch' });
		});

		it('treats VCDM types in a different order as the same type', () => {
			const result = diffCredentials(
				vcdm2({}, { type: ['VerifiableCredential', 'DiplomaCredential'] }),
				vcdm2({}, { type: ['DiplomaCredential', 'VerifiableCredential'] }),
			);

			expect(result).toEqual({ ok: true, value: [] });
		});

		it('rejects credentials from different issuers', () => {
			const result = diffCredentials(
				sdJwt({ given_name: 'Alice' }, { issuer: 'https://a.example.com' }),
				sdJwt({ given_name: 'Alice' }, { issuer: 'https://b.example.com' }),
			);

			expect(result).toEqual({ ok: false, error: 'issuer-mismatch' });
		});

		it('rejects formats without user data rules', () => {
			const unknownFormat = 'unknown-format' as VerifiableCredentialFormat;

			const result = diffCredentials(
				credential(unknownFormat, { vct: PID_VCT }, {}),
				credential(unknownFormat, { vct: PID_VCT }, {}),
			);

			expect(result).toEqual({ ok: false, error: 'unsupported-format' });
		});
	});

	describe('values', () => {
		it('returns no changes for identical credentials', () => {
			const claims = {
				given_name: 'Alice',
				address: { street: 'Main St 1', city: 'Stockholm' },
				nationalities: ['SE', 'FI'],
			};

			expect(changesOf(sdJwt(claims), sdJwt(structuredClone(claims)))).toEqual([]);
		});

		it('reports a changed string with both values', () => {
			expect(changesOf(
				sdJwt({ family_name: 'Smith' }),
				sdJwt({ family_name: 'Jones' }),
			)).toEqual([
				{ path: ['family_name'], before: 'Smith', after: 'Jones' },
			]);
		});

		it('reports an added claim with only the new value', () => {
			expect(changesOf(
				sdJwt({}),
				sdJwt({ email: 'alice@example.com' }),
			)).toEqual([
				{ path: ['email'], before: undefined, after: 'alice@example.com' },
			]);
		});

		it('reports a removed claim with only the old value', () => {
			expect(changesOf(
				sdJwt({ email: 'alice@example.com' }),
				sdJwt({}),
			)).toEqual([
				{ path: ['email'], before: 'alice@example.com', after: undefined },
			]);
		});

		it('reports changed numbers, booleans and null', () => {
			expect(changesOf(
				sdJwt({ age: 30, over_18: false, middle_name: null }),
				sdJwt({ age: 31, over_18: true, middle_name: 'Marie' }),
			)).toEqual([
				{ path: ['age'], before: 30, after: 31 },
				{ path: ['over_18'], before: false, after: true },
				{ path: ['middle_name'], before: null, after: 'Marie' },
			]);
		});

		it('does not treat NaN as changed', () => {
			expect(changesOf(sdJwt({ score: NaN }), sdJwt({ score: NaN }))).toEqual([]);
		});

		it('reports a long string by path only', () => {
			const before = 'a'.repeat(300);
			const after = 'b'.repeat(300);

			expect(changesOf(sdJwt({ picture: before }), sdJwt({ picture: after }))).toEqual([
				{ path: ['picture'], before: undefined, after: undefined },
			]);
		});

		it('reports a string of exactly 256 characters with its values', () => {
			const before = 'a'.repeat(256);
			const after = 'b'.repeat(256);

			expect(changesOf(sdJwt({ note: before }), sdJwt({ note: after }))).toEqual([
				{ path: ['note'], before, after },
			]);
		});

		it('reports a short string replaced by a long one with only the short value', () => {
			const long = 'x'.repeat(257);

			expect(changesOf(sdJwt({ note: 'short' }), sdJwt({ note: long }))).toEqual([
				{ path: ['note'], before: 'short', after: undefined },
			]);
		});
	});

	describe('nesting', () => {
		it('reports the full path of a changed nested claim', () => {
			expect(changesOf(
				sdJwt({ address: { street: 'Main St 1', city: 'Stockholm' } }),
				sdJwt({ address: { street: 'Main St 2', city: 'Stockholm' } }),
			)).toEqual([
				{ path: ['address', 'street'], before: 'Main St 1', after: 'Main St 2' },
			]);
		});

		it('reports every claim of an added object', () => {
			expect(changesOf(
				sdJwt({}),
				sdJwt({ address: { street: 'Main St 1', city: 'Stockholm' } }),
			)).toEqual([
				{ path: ['address', 'street'], before: undefined, after: 'Main St 1' },
				{ path: ['address', 'city'], before: undefined, after: 'Stockholm' },
			]);
		});

		it('reports every claim of a removed object', () => {
			expect(changesOf(
				sdJwt({ address: { street: 'Main St 1' } }),
				sdJwt({}),
			)).toEqual([
				{ path: ['address', 'street'], before: 'Main St 1', after: undefined },
			]);
		});

		it('reports an object replaced by a string at the shared path', () => {
			expect(changesOf(
				sdJwt({ address: { street: 'Main St 1' } }),
				sdJwt({ address: 'Main St 1, Stockholm' }),
			)).toEqual([
				{ path: ['address'], before: undefined, after: 'Main St 1, Stockholm' },
			]);
		});

		it('reports an object replaced by null at the shared path', () => {
			expect(changesOf(
				sdJwt({ address: { street: 'Main St 1' } }),
				sdJwt({ address: null }),
			)).toEqual([
				{ path: ['address'], before: undefined, after: null },
			]);
		});
	});

	describe('arrays', () => {
		it('reports a changed list of plain values as a whole', () => {
			expect(changesOf(
				sdJwt({ nationalities: ['SE', 'FI'] }),
				sdJwt({ nationalities: ['SE', 'NO'] }),
			)).toEqual([
				{ path: ['nationalities'], before: ['SE', 'FI'], after: ['SE', 'NO'] },
			]);
		});

		it('reports an insert at the start as one change', () => {
			expect(changesOf(
				sdJwt({ nationalities: ['SE', 'FI'] }),
				sdJwt({ nationalities: ['NO', 'SE', 'FI'] }),
			)).toEqual([
				{ path: ['nationalities'], before: ['SE', 'FI'], after: ['NO', 'SE', 'FI'] },
			]);
		});

		it('reports a reordered list', () => {
			expect(changesOf(
				sdJwt({ nationalities: ['SE', 'FI'] }),
				sdJwt({ nationalities: ['FI', 'SE'] }),
			)).toEqual([
				{ path: ['nationalities'], before: ['SE', 'FI'], after: ['FI', 'SE'] },
			]);
		});

		it('reports an added list with only the new value', () => {
			expect(changesOf(
				sdJwt({}),
				sdJwt({ nationalities: ['SE', 'FI'] }),
			)).toEqual([
				{ path: ['nationalities'], before: undefined, after: ['SE', 'FI'] },
			]);
		});

		it('reports a removed list with only the old value', () => {
			expect(changesOf(
				sdJwt({ nationalities: ['SE', 'FI'] }),
				sdJwt({}),
			)).toEqual([
				{ path: ['nationalities'], before: ['SE', 'FI'], after: undefined },
			]);
		});

		it('reports an emptied list', () => {
			expect(changesOf(
				sdJwt({ nationalities: ['SE'] }),
				sdJwt({ nationalities: [] }),
			)).toEqual([
				{ path: ['nationalities'], before: ['SE'], after: [] },
			]);
		});

		it('compares dates in a list by time and reports them as ISO strings', () => {
			expect(changesOf(
				sdJwt({ dates: [new Date('2020-01-01T00:00:00Z')] }),
				sdJwt({ dates: [new Date('2020-01-01T00:00:00Z')] }),
			)).toEqual([]);

			expect(changesOf(
				sdJwt({ dates: [new Date('2020-01-01T00:00:00Z')] }),
				sdJwt({ dates: [new Date('2021-01-01T00:00:00Z')] }),
			)).toEqual([
				{
					path: ['dates'],
					before: ['2020-01-01T00:00:00.000Z'],
					after: ['2021-01-01T00:00:00.000Z'],
				},
			]);
		});

		it('reports a list with a long string by path only', () => {
			expect(changesOf(
				sdJwt({ notes: ['short'] }),
				sdJwt({ notes: ['x'.repeat(300)] }),
			)).toEqual([
				{ path: ['notes'], before: ['short'], after: undefined },
			]);
		});

		it('reports a list longer than 256 characters as JSON by path only', () => {
			expect(changesOf(
				sdJwt({ codes: [] }),
				sdJwt({ codes: Array.from({ length: 60 }, (_, i) => `c${i}`) }),
			)).toEqual([
				{ path: ['codes'], before: [], after: undefined },
			]);
		});

		it('reports changes inside objects in a list by index', () => {
			expect(changesOf(
				sdJwt({ places: [{ city: 'Stockholm' }, { city: 'Oslo' }] }),
				sdJwt({ places: [{ city: 'Stockholm' }, { city: 'Bergen' }] }),
			)).toEqual([
				{ path: ['places', 1, 'city'], before: 'Oslo', after: 'Bergen' },
			]);
		});

		it('reports a list replaced by an object at the shared path', () => {
			expect(changesOf(
				sdJwt({ nationalities: ['SE'] }),
				sdJwt({ nationalities: { primary: 'SE' } }),
			)).toEqual([
				{ path: ['nationalities'], before: ['SE'], after: undefined },
			]);
		});
	});

	describe('dates', () => {
		it('does not report equal dates in different instances', () => {
			expect(changesOf(
				mdoc({ [PID_DOCTYPE]: { birth_date: new Date('1990-01-01') } }),
				mdoc({ [PID_DOCTYPE]: { birth_date: new Date('1990-01-01') } }),
			)).toEqual([]);
		});

		it('reports changed dates as ISO strings', () => {
			expect(changesOf(
				mdoc({ [PID_DOCTYPE]: { birth_date: new Date('1990-01-01T00:00:00Z') } }),
				mdoc({ [PID_DOCTYPE]: { birth_date: new Date('1991-02-03T00:00:00Z') } }),
			)).toEqual([
				{
					path: [PID_DOCTYPE, 'birth_date'],
					before: '1990-01-01T00:00:00.000Z',
					after: '1991-02-03T00:00:00.000Z',
				},
			]);
		});

		it('reports a date that became a string', () => {
			expect(changesOf(
				mdoc({ [PID_DOCTYPE]: { birth_date: new Date('1990-01-01T00:00:00Z') } }),
				mdoc({ [PID_DOCTYPE]: { birth_date: '1990-01-01' } }),
			)).toEqual([
				{
					path: [PID_DOCTYPE, 'birth_date'],
					before: '1990-01-01T00:00:00.000Z',
					after: '1990-01-01',
				},
			]);
		});
	});

	describe('binary values', () => {
		it('does not report equal bytes in different instances', () => {
			expect(changesOf(
				mdoc({ [PID_DOCTYPE]: { portrait: new Uint8Array([1, 2, 3]) } }),
				mdoc({ [PID_DOCTYPE]: { portrait: new Uint8Array([1, 2, 3]) } }),
			)).toEqual([]);
		});

		it('compares bytes of views into larger buffers', () => {
			const before = new Uint8Array([9, 1, 2, 3, 9]).subarray(1, 4);
			const after = new Uint8Array([1, 2, 3]);

			expect(changesOf(
				mdoc({ [PID_DOCTYPE]: { portrait: before } }),
				mdoc({ [PID_DOCTYPE]: { portrait: after } }),
			)).toEqual([]);
		});

		it('reports changed bytes by path only', () => {
			expect(changesOf(
				mdoc({ [PID_DOCTYPE]: { portrait: new Uint8Array([1, 2, 3]) } }),
				mdoc({ [PID_DOCTYPE]: { portrait: new Uint8Array([1, 2, 4]) } }),
			)).toEqual([
				{ path: [PID_DOCTYPE, 'portrait'], before: undefined, after: undefined },
			]);
		});

		it('reports bytes of a different length by path only', () => {
			expect(changesOf(
				mdoc({ [PID_DOCTYPE]: { portrait: new Uint8Array([1, 2]) } }),
				mdoc({ [PID_DOCTYPE]: { portrait: new Uint8Array([1, 2, 3]) } }),
			)).toEqual([
				{ path: [PID_DOCTYPE, 'portrait'], before: undefined, after: undefined },
			]);
		});
	});

	describe('SD-JWT VC', () => {
		it('ignores technical claims', () => {
			expect(changesOf(
				sdJwt({
					iss: ISSUER,
					sub: 'subject-1',
					aud: 'wallet',
					iat: 1000,
					nbf: 1000,
					exp: 2000,
					jti: 'id-1',
					cnf: { jwk: { kty: 'EC', x: 'a', y: 'a' } },
					status: { status_list: { idx: 1, uri: 'https://status/1' } },
					vct: PID_VCT,
					'vct#integrity': 'sha256-a',
					_sd_alg: 'sha-256',
					given_name: 'Alice',
				}),
				sdJwt({
					iss: ISSUER,
					sub: 'subject-2',
					aud: 'other',
					iat: 3000,
					nbf: 3000,
					exp: 4000,
					jti: 'id-2',
					cnf: { jwk: { kty: 'EC', x: 'b', y: 'b' } },
					status: { status_list: { idx: 2, uri: 'https://status/2' } },
					vct: PID_VCT,
					'vct#integrity': 'sha256-b',
					_sd_alg: 'sha-512',
					given_name: 'Alice',
				}),
			)).toEqual([]);
		});

		it('reports user claims next to changed technical claims', () => {
			expect(changesOf(
				sdJwt({ iat: 1000, exp: 2000, given_name: 'Alice' }),
				sdJwt({ iat: 3000, exp: 4000, given_name: 'Alicia' }),
			)).toEqual([
				{ path: ['given_name'], before: 'Alice', after: 'Alicia' },
			]);
		});

		it('works for vc+sd-jwt as well as dc+sd-jwt', () => {
			const format = VerifiableCredentialFormat.VC_SDJWT;

			expect(changesOf(
				sdJwt({ iat: 1, given_name: 'Alice' }, { format }),
				sdJwt({ iat: 2, given_name: 'Bob' }, { format }),
			)).toEqual([
				{ path: ['given_name'], before: 'Alice', after: 'Bob' },
			]);
		});
	});

	describe('mdoc', () => {
		it('keeps the namespace in the path', () => {
			expect(changesOf(
				mdoc({ [PID_DOCTYPE]: { family_name: 'Smith' } }),
				mdoc({ [PID_DOCTYPE]: { family_name: 'Jones' } }),
			)).toEqual([
				{ path: [PID_DOCTYPE, 'family_name'], before: 'Smith', after: 'Jones' },
			]);
		});

		it('reports claims of an added namespace', () => {
			const domestic = 'eu.europa.ec.eudi.pid.se.1';

			expect(changesOf(
				mdoc({ [PID_DOCTYPE]: { family_name: 'Smith' } }),
				mdoc({
					[PID_DOCTYPE]: { family_name: 'Smith' },
					[domestic]: { personal_number: '199001011234' },
				}),
			)).toEqual([
				{ path: [domestic, 'personal_number'], before: undefined, after: '199001011234' },
			]);
		});
	});

	describe('VCDM 2.0', () => {
		for (const format of [
			VerifiableCredentialFormat.VCDM2_JOSE,
			VerifiableCredentialFormat.VCDM2_SDJWT,
			VerifiableCredentialFormat.LDP_VC,
		]) {
			it(`only compares credentialSubject for ${format}`, () => {
				expect(changesOf(
					vcdm2({
						'@context': ['https://www.w3.org/ns/credentials/v2'],
						id: 'urn:uuid:1',
						issuer: ISSUER,
						validFrom: '2025-01-01T00:00:00Z',
						validUntil: '2026-01-01T00:00:00Z',
						credentialStatus: { id: 'https://status/1#1' },
						proof: { proofValue: 'a' },
						iat: 1000,
						exp: 2000,
						credentialSubject: { name: 'Alice' },
					}, { format }),
					vcdm2({
						'@context': ['https://www.w3.org/ns/credentials/v2'],
						id: 'urn:uuid:2',
						issuer: ISSUER,
						validFrom: '2026-01-01T00:00:00Z',
						validUntil: '2027-01-01T00:00:00Z',
						credentialStatus: { id: 'https://status/1#2' },
						proof: { proofValue: 'b' },
						iat: 3000,
						exp: 4000,
						credentialSubject: { name: 'Alicia' },
					}, { format }),
				)).toEqual([
					{ path: ['credentialSubject', 'name'], before: 'Alice', after: 'Alicia' },
				]);
			});
		}

		it('returns no changes when neither side has a credentialSubject', () => {
			expect(changesOf(
				vcdm2({ validFrom: '2025-01-01T00:00:00Z' }),
				vcdm2({ validFrom: '2026-01-01T00:00:00Z' }),
			)).toEqual([]);
		});

		it('reports every claim of a credentialSubject that appeared', () => {
			expect(changesOf(
				vcdm2({}),
				vcdm2({ credentialSubject: { name: 'Alice' } }),
			)).toEqual([
				{ path: ['credentialSubject', 'name'], before: undefined, after: 'Alice' },
			]);
		});
	});

	describe('JWT VC JSON', () => {
		it('only compares vc.credentialSubject', () => {
			expect(changesOf(
				jwtVcJson({
					iss: ISSUER,
					iat: 1000,
					exp: 2000,
					jti: 'id-1',
					vc: {
						'@context': ['https://www.w3.org/2018/credentials/v1'],
						issuanceDate: '2025-01-01T00:00:00Z',
						credentialSubject: { degree: 'BSc' },
					},
				}),
				jwtVcJson({
					iss: ISSUER,
					iat: 3000,
					exp: 4000,
					jti: 'id-2',
					vc: {
						'@context': ['https://www.w3.org/2018/credentials/v1'],
						issuanceDate: '2026-01-01T00:00:00Z',
						credentialSubject: { degree: 'MSc' },
					},
				}),
			)).toEqual([
				{ path: ['vc', 'credentialSubject', 'degree'], before: 'BSc', after: 'MSc' },
			]);
		});

		it('returns no changes when vc is missing on both sides', () => {
			expect(changesOf(jwtVcJson({ iat: 1 }), jwtVcJson({ iat: 2 }))).toEqual([]);
		});
	});

	describe('direction', () => {
		it('swaps before and after when the arguments are swapped', () => {
			const older = sdJwt({ family_name: 'Smith' });
			const newer = sdJwt({ family_name: 'Jones' });

			expect(changesOf(newer, older)).toEqual([
				{ path: ['family_name'], before: 'Jones', after: 'Smith' },
			]);
		});
	});
});

function changesOf(before: DiffInput, after: DiffInput) {
	const result = diffCredentials(before, after);
	if (result.ok === false) throw new Error(`Unexpected diff error: ${result.error}`);
	return result.value;
}

function sdJwt(
	signedClaims: Record<string, unknown>,
	options: { vct?: string; issuer?: string; format?: VerifiableCredentialFormat } = {},
): DiffInput {
	return credential(
		options.format ?? VerifiableCredentialFormat.DC_SDJWT,
		{ vct: options.vct ?? PID_VCT },
		signedClaims,
		options.issuer,
	);
}

function mdoc(
	signedClaims: Record<string, unknown>,
	options: { doctype?: string } = {},
): DiffInput {
	return credential(
		VerifiableCredentialFormat.MSO_MDOC,
		{ doctype: options.doctype ?? PID_DOCTYPE },
		signedClaims,
	);
}

function vcdm2(
	signedClaims: Record<string, unknown>,
	options: { type?: string[]; format?: VerifiableCredentialFormat } = {},
): DiffInput {
	return credential(
		options.format ?? VerifiableCredentialFormat.VCDM2_JOSE,
		{ type: options.type ?? ['VerifiableCredential'] },
		signedClaims,
	);
}

function jwtVcJson(signedClaims: Record<string, unknown>): DiffInput {
	return credential(
		VerifiableCredentialFormat.JWT_VC_JSON,
		{ type: ['VerifiableCredential'] },
		signedClaims,
	);
}

function credential(
	format: VerifiableCredentialFormat,
	identity: { vct: string } | { doctype: string } | { type: string[] },
	signedClaims: Record<string, unknown>,
	issuer = ISSUER,
): DiffInput {
	const parsedCredential = {
		metadata: {
			credential: {
				format,
				...identity,
				name: async () => null,
				TypeMetadata: {},
				image: { dataUri: async () => null },
				rendering: async () => null,
			},
			issuer: { id: issuer, name: issuer },
		},
		validityInfo: {},
		signedClaims,
	} as unknown as ParsedCredential;

	return { format, parsedCredential };
}
