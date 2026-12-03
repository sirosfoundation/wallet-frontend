import { describe, expect, it, beforeEach, vi, type Mock } from 'vitest';
import * as jose from 'jose';
import * as core from '@sd-jwt/core';
import { validateChain } from '../../utils/pki';
import { logger } from '@/logger';
import {
	verifySdJwtBasedOnTrustAnchors,
	applySelectiveDisclosure,
} from './sd-jwt';

vi.mock('../../utils/pki', () => ({
	fromPemToPKIJSCertificate: vi.fn(() => ({})),
	toPem: vi.fn((cert: string) => cert),
	getPublicKeyFromB64Cert: vi.fn(() => '-----BEGIN CERTIFICATE-----'),
	validateChain: vi.fn(),
}));

vi.mock('@/logger', () => ({ logger: { error: vi.fn() } }));

// Keep jose's real base64url so header parsing works, but stub the crypto calls.
vi.mock('jose', async (importOriginal) => {
	const actual = await importOriginal<typeof import('jose')>();
	return { ...actual, importX509: vi.fn(), jwtVerify: vi.fn() };
});

const mockValidateChain = validateChain as Mock;
const mockImportX509 = jose.importX509 as Mock;
const mockJwtVerify = jose.jwtVerify as Mock;
const mockLoggerError = logger.error as Mock;

type SdJwtCore = typeof core;

/**
 * Claims that are visible in the test credential when nothing is disclosed.
 */
const UNDISCLOSED_CLAIMS = {
	issuing_country: 'SE',
	languages: ['sv'],
	degrees: [],
};

describe('verifySdJwtBasedOnTrustAnchors', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('returns false when the certificate chain is invalid', async () => {
		mockValidateChain.mockResolvedValue(false);

		const result = await verifySdJwtBasedOnTrustAnchors(buildSdJwt());

		expect(result).toBe(false);
		expect(mockImportX509).not.toHaveBeenCalled();
		expect(mockJwtVerify).not.toHaveBeenCalled();
	});

	it('returns true when the chain is valid and the signature verifies', async () => {
		mockValidateChain.mockResolvedValue(true);
		mockImportX509.mockResolvedValue({} as CryptoKey);
		mockJwtVerify.mockResolvedValue({} as never);

		const result = await verifySdJwtBasedOnTrustAnchors(buildSdJwt());

		expect(result).toBe(true);
		expect(mockJwtVerify).toHaveBeenCalledOnce();
	});

	it('returns false and logs when signature verification fails', async () => {
		mockValidateChain.mockResolvedValue(true);
		mockImportX509.mockResolvedValue({} as CryptoKey);
		mockJwtVerify.mockRejectedValue(new Error('bad signature'));

		const result = await verifySdJwtBasedOnTrustAnchors(buildSdJwt());

		expect(result).toBe(false);
		expect(mockLoggerError).toHaveBeenCalled();
	});
});

describe('applySelectiveDisclosure', () => {
	let credential: string;

	beforeEach(async () => {
		credential = await issueCredential(core);
	});

	it('returns the credential unchanged when there are no disclosures', async () => {
		const plain = 'header.payload.signature';

		const result = await applySelectiveDisclosure(plain, [['email']]);

		expect(result).toBe(plain);
	});

	it('rejects a credential with a __proto__ claim without polluting Object.prototype', async () => {
		const polluting = await new core.SdJwtInstance({
			hasher: sha256,
			saltGenerator: () => crypto.randomUUID(),
			signer: () => 'signature',
			signAlg: 'ES256',
		}).issue(
			JSON.parse('{"__proto__": {"polluted": true}}'),
			JSON.parse('{"_sd": ["__proto__"], "__proto__": {"_sd": ["polluted"]}}'),
		);

		await expect(
			applySelectiveDisclosure(polluting, [['__proto__', 'polluted']]),
		).rejects.toThrow();
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
	});

	describe('presentation format', () => {
		it('keeps the issuer-signed JWT untouched', async () => {
			const presentation = await applySelectiveDisclosure(credential, [
				['given_name'],
			]);

			expect(presentation.split('~')[0]).toBe(credential.split('~')[0]);
		});

		it('ends with a tilde and carries no key binding JWT', async () => {
			const presentation = await applySelectiveDisclosure(credential, [
				['given_name'],
			]);

			expect(presentation.endsWith('~')).toBe(true);
		});

		it('only contains disclosures that were in the original credential', async () => {
			const original = new Set(credential.split('~').slice(1, -1));

			const presentation = await applySelectiveDisclosure(credential, [
				['address'],
				['languages'],
				['degrees'],
			]);
			const disclosures = presentation.split('~').slice(1, -1);

			expect(disclosures.length).toBeGreaterThan(0);
			for (const disclosure of disclosures) {
				expect(original.has(disclosure)).toBe(true);
			}
		});

		it('does not repeat a disclosure when a claim is requested twice', async () => {
			const presentation = await applySelectiveDisclosure(credential, [
				['given_name'],
				['given_name'],
			]);

			expect(presentation.split('~').slice(1, -1)).toHaveLength(1);
		});
	});

	describe('nothing to disclose', () => {
		it('discloses nothing when no claims are requested', async () => {
			const presentation = await applySelectiveDisclosure(credential, []);

			expect(await disclosedPaths(core, presentation)).toEqual([]);
			expect(await disclosedClaims(core, presentation)).toEqual(
				UNDISCLOSED_CLAIMS,
			);
		});

		it('discloses nothing for an empty path', async () => {
			const presentation = await applySelectiveDisclosure(credential, [[]]);

			expect(await disclosedPaths(core, presentation)).toEqual([]);
		});

		it('discloses nothing when only unknown claims are requested', async () => {
			const presentation = await applySelectiveDisclosure(credential, [
				['family_name'],
			]);

			expect(await disclosedPaths(core, presentation)).toEqual([]);
			expect(await disclosedClaims(core, presentation)).toEqual(
				UNDISCLOSED_CLAIMS,
			);
		});

		it('does not disclose the parent of an unknown child', async () => {
			const presentation = await applySelectiveDisclosure(credential, [
				['address', 'city'],
			]);

			expect(await disclosedPaths(core, presentation)).toEqual([]);
			expect(await disclosedClaims(core, presentation)).toEqual(
				UNDISCLOSED_CLAIMS,
			);
		});

		it('does not disclose any ancestor of an unknown deep child', async () => {
			const presentation = await applySelectiveDisclosure(credential, [
				['address', 'geo', 'alt'],
			]);

			expect(await disclosedPaths(core, presentation)).toEqual([]);
		});

		it('does not disclose a list for an out-of-range item', async () => {
			const presentation = await applySelectiveDisclosure(credential, [
				['nationalities', 9],
			]);

			expect(await disclosedPaths(core, presentation)).toEqual([]);
		});

		it('does not disclose a list item for an unknown field', async () => {
			const presentation = await applySelectiveDisclosure(credential, [
				['degrees', 0, 'year'],
			]);

			expect(await disclosedPaths(core, presentation)).toEqual([]);
		});

		it('does not disclose a claim whose name merely starts with the requested name', async () => {
			const presentation = await applySelectiveDisclosure(credential, [
				['given'],
			]);

			expect(await disclosedPaths(core, presentation)).toEqual([]);
		});

		it('discloses nothing for a field name used as a list index', async () => {
			const presentation = await applySelectiveDisclosure(credential, [
				['nationalities', 'foo'],
			]);

			expect(await disclosedPaths(core, presentation)).toEqual([]);
		});

		it('discloses nothing for an "all items" wildcard on an object', async () => {
			const presentation = await applySelectiveDisclosure(credential, [
				['address', null],
			]);

			expect(await disclosedPaths(core, presentation)).toEqual([]);
		});

		it('discloses nothing for a wildcard partway into an object', async () => {
			const presentation = await applySelectiveDisclosure(credential, [
				['address', null, 'lat'],
			]);

			expect(await disclosedPaths(core, presentation)).toEqual([]);
		});

		it('discloses nothing extra when a non-SD claim is requested', async () => {
			const presentation = await applySelectiveDisclosure(credential, [
				['issuing_country'],
			]);

			expect(await disclosedPaths(core, presentation)).toEqual([]);
			expect(await disclosedClaims(core, presentation)).toEqual(
				UNDISCLOSED_CLAIMS,
			);
		});
	});

	describe('top-level claims', () => {
		it('discloses only the requested top-level claim', async () => {
			const presentation = await applySelectiveDisclosure(credential, [
				['given_name'],
			]);

			expect(await disclosedPaths(core, presentation)).toEqual(['given_name']);
			expect(await disclosedClaims(core, presentation)).toEqual({
				...UNDISCLOSED_CLAIMS,
				given_name: 'Erika',
			});
		});

		it('discloses a claim whose name contains a dot', async () => {
			const presentation = await applySelectiveDisclosure(credential, [
				['https://example.com/is_root'],
			]);

			expect(await disclosedPaths(core, presentation)).toEqual([
				'https://example~1com/is_root',
			]);
			expect(await disclosedClaims(core, presentation)).toEqual({
				...UNDISCLOSED_CLAIMS,
				'https://example.com/is_root': true,
			});
		});

		it('discloses a claim whose name contains a tilde', async () => {
			const presentation = await applySelectiveDisclosure(credential, [
				['odd~name'],
			]);

			expect(await disclosedPaths(core, presentation)).toEqual(['odd~0name']);
			expect(await disclosedClaims(core, presentation)).toEqual({
				...UNDISCLOSED_CLAIMS,
				'odd~name': 'tilde',
			});
		});
	});

	describe('list that is SD as a whole', () => {
		it('discloses the entire list when it is requested', async () => {
			const presentation = await applySelectiveDisclosure(credential, [
				['nationalities'],
			]);

			expect(await disclosedPaths(core, presentation)).toEqual([
				'nationalities',
			]);
			expect(await disclosedClaims(core, presentation)).toEqual({
				...UNDISCLOSED_CLAIMS,
				nationalities: ['SE', 'DE'],
			});
		});

		// The items are not individually SD, so the only way to reveal one is to reveal the list.
		it('discloses the entire list when a single item is requested', async () => {
			const presentation = await applySelectiveDisclosure(credential, [
				['nationalities', 1],
			]);

			expect(await disclosedPaths(core, presentation)).toEqual([
				'nationalities',
			]);
			expect(await disclosedClaims(core, presentation)).toEqual({
				...UNDISCLOSED_CLAIMS,
				nationalities: ['SE', 'DE'],
			});
		});

		it('discloses the entire list for a DCQL "all items" wildcard', async () => {
			const presentation = await applySelectiveDisclosure(credential, [
				['nationalities', null],
			]);

			expect(await disclosedPaths(core, presentation)).toEqual([
				'nationalities',
			]);
		});
	});

	describe('list where each item is SD', () => {
		it('discloses every SD item when the list is requested', async () => {
			const presentation = await applySelectiveDisclosure(credential, [
				['languages'],
			]);

			expect(await disclosedPaths(core, presentation)).toEqual([
				'languages.1',
				'languages.2',
			]);
			expect(await disclosedClaims(core, presentation)).toEqual({
				...UNDISCLOSED_CLAIMS,
				languages: ['sv', 'en', 'de'],
			});
		});

		// The index refers to the item's position in the issued list, not in the disclosed one.
		it('discloses only the requested item, by its original index', async () => {
			const presentation = await applySelectiveDisclosure(credential, [
				['languages', 2],
			]);

			expect(await disclosedPaths(core, presentation)).toEqual(['languages.2']);
			expect(await disclosedClaims(core, presentation)).toEqual({
				...UNDISCLOSED_CLAIMS,
				languages: ['sv', 'de'],
			});
		});

		it('discloses several requested items', async () => {
			const presentation = await applySelectiveDisclosure(credential, [
				['languages', 1],
				['languages', 2],
			]);

			expect(await disclosedPaths(core, presentation)).toEqual([
				'languages.1',
				'languages.2',
			]);
		});

		it('discloses nothing when a non-SD item is requested', async () => {
			const presentation = await applySelectiveDisclosure(credential, [
				['languages', 0],
			]);

			expect(await disclosedPaths(core, presentation)).toEqual([]);
		});

		it('discloses nothing when an out-of-range item is requested', async () => {
			const presentation = await applySelectiveDisclosure(credential, [
				['languages', 9],
			]);

			expect(await disclosedPaths(core, presentation)).toEqual([]);
		});

		it('discloses every SD item for a DCQL "all items" wildcard', async () => {
			const presentation = await applySelectiveDisclosure(credential, [
				['languages', null],
			]);

			expect(await disclosedPaths(core, presentation)).toEqual([
				'languages.1',
				'languages.2',
			]);
		});
	});

	describe('list of SD objects with SD fields', () => {
		it('discloses every item and all their fields when the list is requested', async () => {
			const presentation = await applySelectiveDisclosure(credential, [
				['degrees'],
			]);

			expect(await disclosedPaths(core, presentation)).toEqual([
				'degrees.0',
				'degrees.0.type',
				'degrees.1',
				'degrees.1.type',
			]);
			expect(await disclosedClaims(core, presentation)).toEqual({
				...UNDISCLOSED_CLAIMS,
				degrees: [
					{ type: 'BSc', university: 'KTH' },
					{ type: 'MSc', university: 'LU' },
				],
			});
		});

		it('discloses one item and all its fields when the item is requested', async () => {
			const presentation = await applySelectiveDisclosure(credential, [
				['degrees', 1],
			]);

			expect(await disclosedPaths(core, presentation)).toEqual([
				'degrees.1',
				'degrees.1.type',
			]);
			expect(await disclosedClaims(core, presentation)).toEqual({
				...UNDISCLOSED_CLAIMS,
				degrees: [{ type: 'MSc', university: 'LU' }],
			});
		});

		it('discloses the item, but only the requested field, when a field of an item is requested', async () => {
			const presentation = await applySelectiveDisclosure(credential, [
				['degrees', 0, 'type'],
			]);

			expect(await disclosedPaths(core, presentation)).toEqual([
				'degrees.0',
				'degrees.0.type',
			]);
			expect(await disclosedClaims(core, presentation)).toEqual({
				...UNDISCLOSED_CLAIMS,
				degrees: [{ type: 'BSc', university: 'KTH' }],
			});
		});

		// `university` is not separately disclosable, so revealing it means
		// revealing the item that holds it - and nothing else of that item.
		it('discloses the item to reveal a plain field inside it', async () => {
			const presentation = await applySelectiveDisclosure(credential, [
				['degrees', 0, 'university'],
			]);

			expect(await disclosedPaths(core, presentation)).toEqual(['degrees.0']);
			expect(await disclosedClaims(core, presentation)).toEqual({
				...UNDISCLOSED_CLAIMS,
				degrees: [{ university: 'KTH' }],
			});
		});

		it('discloses the field in every item for a DCQL "all items" wildcard', async () => {
			const presentation = await applySelectiveDisclosure(credential, [
				['degrees', null, 'type'],
			]);

			expect(await disclosedPaths(core, presentation)).toEqual([
				'degrees.0',
				'degrees.0.type',
				'degrees.1',
				'degrees.1.type',
			]);
		});
	});

	describe('nested object', () => {
		it('discloses the object and every descendant when the object is requested', async () => {
			const presentation = await applySelectiveDisclosure(credential, [
				['address'],
			]);

			expect(await disclosedPaths(core, presentation)).toEqual([
				'address',
				'address.country',
				'address.geo',
				'address.geo.lat',
				'address.geo.lng',
				'address.street',
			]);
			expect(await disclosedClaims(core, presentation)).toEqual({
				...UNDISCLOSED_CLAIMS,
				address: {
					street: 'Main St',
					country: 'SE',
					geo: { lat: 59.3, lng: 18.1 },
				},
			});
		});

		it('discloses the parent and only the requested child when a child is requested', async () => {
			const presentation = await applySelectiveDisclosure(credential, [
				['address', 'street'],
			]);

			expect(await disclosedPaths(core, presentation)).toEqual([
				'address',
				'address.street',
			]);
			expect(await disclosedClaims(core, presentation)).toEqual({
				...UNDISCLOSED_CLAIMS,
				address: { street: 'Main St' },
			});
		});

		it('discloses several requested children', async () => {
			const presentation = await applySelectiveDisclosure(credential, [
				['address', 'street'],
				['address', 'country'],
			]);

			expect(await disclosedPaths(core, presentation)).toEqual([
				'address',
				'address.country',
				'address.street',
			]);
		});

		it('discloses every ancestor and only the requested leaf when a deep child is requested', async () => {
			const presentation = await applySelectiveDisclosure(credential, [
				['address', 'geo', 'lat'],
			]);

			expect(await disclosedPaths(core, presentation)).toEqual([
				'address',
				'address.geo',
				'address.geo.lat',
			]);
			expect(await disclosedClaims(core, presentation)).toEqual({
				...UNDISCLOSED_CLAIMS,
				address: { geo: { lat: 59.3 } },
			});
		});

		it('discloses the whole sub-object when an intermediate object is requested', async () => {
			const presentation = await applySelectiveDisclosure(credential, [
				['address', 'geo'],
			]);

			expect(await disclosedPaths(core, presentation)).toEqual([
				'address',
				'address.geo',
				'address.geo.lat',
				'address.geo.lng',
			]);
		});

		it('discloses the whole object when both it and one of its children are requested', async () => {
			const presentation = await applySelectiveDisclosure(credential, [
				['address', 'street'],
				['address'],
			]);

			expect(await disclosedPaths(core, presentation)).toEqual([
				'address',
				'address.country',
				'address.geo',
				'address.geo.lat',
				'address.geo.lng',
				'address.street',
			]);
		});
	});

	describe('list that is SD as a whole with SD items', () => {
		it('discloses the list and every item when the list is requested', async () => {
			const presentation = await applySelectiveDisclosure(credential, [
				['residences'],
			]);

			expect(await disclosedPaths(core, presentation)).toEqual([
				'residences',
				'residences.0',
				'residences.1',
			]);
			expect(await disclosedClaims(core, presentation)).toEqual({
				...UNDISCLOSED_CLAIMS,
				residences: ['SE', 'NO'],
			});
		});

		// The list disclosure is needed to reach the item at all, but the other
		// item stays hidden.
		it('discloses the list and only the requested item', async () => {
			const presentation = await applySelectiveDisclosure(credential, [
				['residences', 1],
			]);

			expect(await disclosedPaths(core, presentation)).toEqual([
				'residences',
				'residences.1',
			]);
			expect(await disclosedClaims(core, presentation)).toEqual({
				...UNDISCLOSED_CLAIMS,
				residences: ['NO'],
			});
		});

		it('discloses the list and every item for a DCQL "all items" wildcard', async () => {
			const presentation = await applySelectiveDisclosure(credential, [
				['residences', null],
			]);

			expect(await disclosedPaths(core, presentation)).toEqual([
				'residences',
				'residences.0',
				'residences.1',
			]);
		});
	});

	describe('object with nothing separately disclosable inside it', () => {
		// The issuer made only the object SD, so asking for one field reveals
		// the whole object. A verifier gets more than it asked for; there is no
		// disclosure that would reveal less.
		it('discloses the whole object when one of its fields is requested', async () => {
			const presentation = await applySelectiveDisclosure(credential, [
				['contact', 'email'],
			]);

			expect(await disclosedPaths(core, presentation)).toEqual(['contact']);
			expect(await disclosedClaims(core, presentation)).toEqual({
				...UNDISCLOSED_CLAIMS,
				contact: { email: 'erika@example.com', phone: '+46 70 000 00 00' },
			});
		});

		it('discloses nothing when a field it does not hold is requested', async () => {
			const presentation = await applySelectiveDisclosure(credential, [
				['contact', 'fax'],
			]);

			expect(await disclosedPaths(core, presentation)).toEqual([]);
		});
	});

	it('discloses exactly the union of several unrelated requests', async () => {
		const presentation = await applySelectiveDisclosure(credential, [
			['given_name'],
			['nationalities'],
			['languages', 2],
			['address', 'street'],
		]);

		expect(await disclosedPaths(core, presentation)).toEqual([
			'address',
			'address.street',
			'given_name',
			'languages.2',
			'nationalities',
		]);
	});
});

function buildSdJwt(): string {
	const header = jose.base64url.encode(
		new TextEncoder().encode(
			JSON.stringify({ alg: 'ES256', x5c: ['MIIBfakeCert'] }),
		),
	);
	return `${header}.eyJzdWIiOiJ0ZXN0In0.signature`;
}

async function issueCredential(core: SdJwtCore): Promise<string> {
	const issuer = new core.SdJwtInstance({
		hasher: sha256,
		saltGenerator: () => crypto.randomUUID(),
		signer: () => 'signature',
		signAlg: 'ES256',
	});

	return issuer.issue(
		{
			issuing_country: 'SE',
			given_name: 'Erika',
			'https://example.com/is_root': true,
			'odd~name': 'tilde',
			address: {
				street: 'Main St',
				country: 'SE',
				geo: { lat: 59.3, lng: 18.1 },
			},
			// SD as a whole, with nothing inside it separately disclosable.
			contact: { email: 'erika@example.com', phone: '+46 70 000 00 00' },
			nationalities: ['SE', 'DE'],
			// SD as a whole AND each item separately disclosable: the shape that
			// appears when two issuers disagree about how to make a list SD.
			residences: ['SE', 'NO'],
			languages: ['sv', 'en', 'de'],
			degrees: [
				{ type: 'BSc', university: 'KTH' },
				{ type: 'MSc', university: 'LU' },
			],
		},
		{
			_sd: [
				'given_name',
				'https://example.com/is_root',
				'odd~name',
				'address',
				'contact',
				'nationalities',
				'residences',
			],
			address: {
				_sd: ['street', 'country', 'geo'],
				geo: { _sd: ['lat', 'lng'] },
			},
			languages: { _sd: [1, 2] },
			residences: { _sd: [0, 1] },
			degrees: { _sd: [0, 1], 0: { _sd: ['type'] }, 1: { _sd: ['type'] } },
		},
	);
}

/**
 * Decodes a presented SD-JWT and returns the paths of the disclosures it carries, sorted.
 */
async function disclosedPaths(
	core: SdJwtCore,
	presentation: string,
): Promise<string[]> {
	const sdJwt = await core.SdJwt.fromEncode(presentation, sha256);
	return sdJwt.presentableKeys(sha256);
}

/**
 * Decodes a presented SD-JWT and returns the claims its disclosures reveal.
 */
async function disclosedClaims(
	core: SdJwtCore,
	presentation: string,
): Promise<Record<string, unknown>> {
	const sdJwt = await core.SdJwt.fromEncode(presentation, sha256);
	return sdJwt.getClaims(sha256);
}

async function sha256(
	data: string | ArrayBuffer,
	alg: string,
): Promise<Uint8Array> {
	const bytes =
		typeof data === 'string'
			? new TextEncoder().encode(data)
			: new Uint8Array(data);
	return new Uint8Array(await crypto.subtle.digest(alg, bytes));
}
