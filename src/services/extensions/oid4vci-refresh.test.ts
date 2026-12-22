import { describe, it, expect } from 'vitest';
import {
	parseOID4VCIRefreshEntry,
	serializeOID4VCIRefreshEntry,
	type OID4VCIRefreshEntry,
} from './oid4vci-refresh';

const BASE = {
	refreshToken: 'rt-1',
	credentialIssuerIdentifier: 'https://issuer.example',
	credentialConfigurationId: 'pid_mdoc',
};

describe('parseOID4VCIRefreshEntry', () => {
	it('returns undefined for a missing value', () => {
		expect(parseOID4VCIRefreshEntry(undefined)).toBeUndefined();
		expect(parseOID4VCIRefreshEntry('')).toBeUndefined();
	});

	it('returns undefined for a value that is not JSON', () => {
		expect(parseOID4VCIRefreshEntry('not json')).toBeUndefined();
	});

	it('returns undefined for JSON that is not an object', () => {
		expect(parseOID4VCIRefreshEntry('"a string"')).toBeUndefined();
		expect(parseOID4VCIRefreshEntry('null')).toBeUndefined();
	});

	it('parses a minimal entry', () => {
		expect(parseOID4VCIRefreshEntry(value(BASE))).toEqual({
			...BASE,
			dpopJwk: undefined,
			dpopKid: undefined,
			reusePolicy: undefined,
		});
	});

	it.each([
		['refreshToken', { ...BASE, refreshToken: 1 }],
		['credentialIssuerIdentifier', { ...BASE, credentialIssuerIdentifier: null }],
		['credentialConfigurationId', { ...BASE, credentialConfigurationId: [] }],
	])('rejects an entry whose %s is not a string', (_field, entry) => {
		expect(parseOID4VCIRefreshEntry(value(entry))).toBeUndefined();
	});

	it('rejects a dpopJwk that is not an object', () => {
		expect(parseOID4VCIRefreshEntry(value({ ...BASE, dpopJwk: 'nope' }))).toBeUndefined();
		expect(parseOID4VCIRefreshEntry(value({ ...BASE, dpopJwk: null }))).toBeUndefined();
	});

	it('rejects a dpopKid that is not a string', () => {
		expect(parseOID4VCIRefreshEntry(value({ ...BASE, dpopKid: 7 }))).toBeUndefined();
	});

	it('rejects an entry carrying both dpopJwk and dpopKid', () => {
		const entry = { ...BASE, dpopJwk: { kty: 'EC' }, dpopKid: 'key-1' };
		expect(parseOID4VCIRefreshEntry(value(entry))).toBeUndefined();
	});

	it('keeps a client-held dpopJwk', () => {
		const jwk = { kty: 'EC', crv: 'P-256', x: 'x', y: 'y', d: 'd' };
		expect(parseOID4VCIRefreshEntry(value({ ...BASE, dpopJwk: jwk }))).toMatchObject({
			dpopJwk: jwk,
			dpopKid: undefined,
		});
	});

	it('keeps a wallet-held dpopKid', () => {
		expect(parseOID4VCIRefreshEntry(value({ ...BASE, dpopKid: 'key-1' }))).toMatchObject({
			dpopKid: 'key-1',
			dpopJwk: undefined,
		});
	});

	it('keeps a valid reuse policy', () => {
		const reusePolicy = {
			id: 'policy-1',
			options: [{ details: ['once_only'], batch_size: 5, reissue_trigger_unused: 1 }],
		};
		expect(parseOID4VCIRefreshEntry(value({ ...BASE, reusePolicy }))).toMatchObject({
			reusePolicy,
		});
	});

	it('drops a malformed reuse policy but keeps the refresh token', () => {
		const parsed = parseOID4VCIRefreshEntry(
			value({ ...BASE, reusePolicy: { options: 'not an array' } }),
		);

		expect(parsed?.refreshToken).toBe('rt-1');
		expect(parsed?.reusePolicy).toBeUndefined();
	});
});

describe('serializeOID4VCIRefreshEntry', () => {
	it('round-trips an entry', () => {
		const entry: OID4VCIRefreshEntry = {
			...BASE,
			dpopKid: 'key-1',
			reusePolicy: { options: [{ details: ['limited_time'] }] },
		};

		expect(parseOID4VCIRefreshEntry(serializeOID4VCIRefreshEntry(entry)))
			.toMatchObject(entry);
	});
});

function value(entry: Record<string, unknown>): string {
	return JSON.stringify(entry);
}
