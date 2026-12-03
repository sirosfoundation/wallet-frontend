import { describe, expect, it, beforeEach, vi, type Mock } from 'vitest';
import * as jose from 'jose';
import { SdJwt } from '@sd-jwt/core';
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

vi.mock('@/logger', () => ({
	logger: { error: vi.fn() },
}));

vi.mock('@sd-jwt/core', () => ({
	SdJwt: { fromEncode: vi.fn() },
}));

// Keep jose's real base64url so header parsing works, but stub the crypto calls.
vi.mock('jose', async (importOriginal) => {
	const actual = await importOriginal<typeof import('jose')>();
	return { ...actual, importX509: vi.fn(), jwtVerify: vi.fn() };
});

const mockValidateChain = validateChain as Mock;
const mockImportX509 = jose.importX509 as Mock;
const mockJwtVerify = jose.jwtVerify as Mock;
const mockFromEncode = SdJwt.fromEncode as unknown as Mock;
const mockLoggerError = logger.error as Mock;

type SdJwtCore = typeof import('@sd-jwt/core');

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
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('returns the credential unchanged when there are no disclosures', async () => {
		const credential = 'header.payload.signature';

		const result = await applySelectiveDisclosure(credential, ['email']);

		expect(result).toBe(credential);
		expect(mockFromEncode).not.toHaveBeenCalled();
	});

	it('presents only the requested claims using a nested disclosure frame', async () => {
		const present = vi.fn().mockResolvedValue('presented-sd-jwt');
		mockFromEncode.mockResolvedValue({ present, presentableKeys: vi.fn().mockResolvedValue([]) });

		const result = await applySelectiveDisclosure(
			'header.payload.sig~disclosure1~disclosure2~',
			['email', 'address.street'],
		);

		expect(result).toBe('presented-sd-jwt');
		expect(present).toHaveBeenCalledWith(
			{ email: true, address: { street: true } },
			expect.any(Function),
		);
	});

	it('merges a claim with its child when the parent comes first', async () => {
		const frame = await presentedFrame(['address', 'address.country']);

		expect(frame).toEqual({ address: { country: true } });
	});

	it('merges a claim with its child when the child comes first', async () => {
		const frame = await presentedFrame(['address.country', 'address']);

		expect(frame).toEqual({ address: { country: true } });
	});

	it('does not pollute Object.prototype through a __proto__ segment', async () => {
		const frame = await presentedFrame(['__proto__.polluted']);

		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
		expect(Object.keys(frame)).toEqual(['__proto__']);
	});
});

describe('applySelectiveDisclosure with a real SD-JWT', () => {
	let core: SdJwtCore;
	let credential: string;

	beforeEach(async () => {
		vi.clearAllMocks();
		core = await vi.importActual<SdJwtCore>('@sd-jwt/core');
		mockFromEncode.mockImplementation(core.SdJwt.fromEncode);
		credential = await issueCredential(core);
	});

	describe('presentation format', () => {
		it('keeps the issuer-signed JWT untouched', async () => {
			const presentation = await applySelectiveDisclosure(credential, ['given_name']);

			expect(presentation.split('~')[0]).toBe(credential.split('~')[0]);
		});

		it('ends with a tilde and carries no key binding JWT', async () => {
			const presentation = await applySelectiveDisclosure(credential, ['given_name']);

			expect(presentation.endsWith('~')).toBe(true);
		});

		it('only contains disclosures that were in the original credential', async () => {
			const original = new Set(credential.split('~').slice(1, -1));

			const presentation = await applySelectiveDisclosure(credential, ['address', 'languages', 'degrees']);
			const disclosures = presentation.split('~').slice(1, -1);

			expect(disclosures.length).toBeGreaterThan(0);
			for (const disclosure of disclosures) {
				expect(original.has(disclosure)).toBe(true);
			}
		});

		it('does not repeat a disclosure when a claim is requested twice', async () => {
			const presentation = await applySelectiveDisclosure(credential, ['given_name', 'given_name']);

			expect(presentation.split('~').slice(1, -1)).toHaveLength(1);
		});
	});

	describe('nothing to disclose', () => {
		it('discloses nothing when no claims are requested', async () => {
			const presentation = await applySelectiveDisclosure(credential, []);

			expect(await disclosedPaths(core, presentation)).toEqual([]);
			expect(await disclosedClaims(core, presentation)).toEqual(UNDISCLOSED_CLAIMS);
		});

		it('discloses nothing when only unknown claims are requested', async () => {
			const presentation = await applySelectiveDisclosure(credential, ['family_name', 'address.city']);

			expect(await disclosedPaths(core, presentation)).toEqual([]);
			expect(await disclosedClaims(core, presentation)).toEqual(UNDISCLOSED_CLAIMS);
		});

		it('does not disclose a claim whose name merely starts with the requested name', async () => {
			const presentation = await applySelectiveDisclosure(credential, ['given']);

			expect(await disclosedPaths(core, presentation)).toEqual([]);
		});

		it('discloses nothing extra when a non-SD claim is requested', async () => {
			const presentation = await applySelectiveDisclosure(credential, ['issuing_country']);

			expect(await disclosedPaths(core, presentation)).toEqual([]);
			expect(await disclosedClaims(core, presentation)).toEqual(UNDISCLOSED_CLAIMS);
		});
	});

	describe('top-level claims', () => {
		it('discloses only the requested top-level claim', async () => {
			const presentation = await applySelectiveDisclosure(credential, ['given_name']);

			expect(await disclosedPaths(core, presentation)).toEqual(['given_name']);
			expect(await disclosedClaims(core, presentation)).toEqual({
				...UNDISCLOSED_CLAIMS,
				given_name: 'Erika',
			});
		});

		// A DCQL path of ['age.over_18'] reaches us as 'age.over_18' after path.join('.').
		it('discloses a claim whose name contains a dot', async () => {
			const presentation = await applySelectiveDisclosure(credential, ['age.over_18']);

			expect(await disclosedClaims(core, presentation)).toEqual({
				...UNDISCLOSED_CLAIMS,
				'age.over_18': true,
			});
		});
	});

	describe('list that is SD as a whole', () => {
		it('discloses the entire list when it is requested', async () => {
			const presentation = await applySelectiveDisclosure(credential, ['nationalities']);

			expect(await disclosedPaths(core, presentation)).toEqual(['nationalities']);
			expect(await disclosedClaims(core, presentation)).toEqual({
				...UNDISCLOSED_CLAIMS,
				nationalities: ['SE', 'DE'],
			});
		});

		// The items are not individually SD, so the only way to reveal one is to reveal the list.
		it('discloses the entire list when a single item is requested', async () => {
			const presentation = await applySelectiveDisclosure(credential, ['nationalities.1']);

			expect(await disclosedPaths(core, presentation)).toEqual(['nationalities']);
			expect(await disclosedClaims(core, presentation)).toEqual({
				...UNDISCLOSED_CLAIMS,
				nationalities: ['SE', 'DE'],
			});
		});
	});

	describe('list where each item is SD', () => {
		it('discloses every SD item when the list is requested', async () => {
			const presentation = await applySelectiveDisclosure(credential, ['languages']);

			expect(await disclosedPaths(core, presentation)).toEqual(['languages.1', 'languages.2']);
			expect(await disclosedClaims(core, presentation)).toEqual({
				...UNDISCLOSED_CLAIMS,
				languages: ['sv', 'en', 'de'],
			});
		});

		// The index refers to the item's position in the issued list, not in the disclosed one.
		it('discloses only the requested item, by its original index', async () => {
			const presentation = await applySelectiveDisclosure(credential, ['languages.2']);

			expect(await disclosedPaths(core, presentation)).toEqual(['languages.2']);
			expect(await disclosedClaims(core, presentation)).toEqual({
				...UNDISCLOSED_CLAIMS,
				languages: ['sv', 'de'],
			});
		});

		it('discloses several requested items', async () => {
			const presentation = await applySelectiveDisclosure(credential, ['languages.1', 'languages.2']);

			expect(await disclosedPaths(core, presentation)).toEqual(['languages.1', 'languages.2']);
		});

		it('discloses nothing when a non-SD item is requested', async () => {
			const presentation = await applySelectiveDisclosure(credential, ['languages.0']);

			expect(await disclosedPaths(core, presentation)).toEqual([]);
		});

		it('discloses nothing when an out-of-range item is requested', async () => {
			const presentation = await applySelectiveDisclosure(credential, ['languages.9']);

			expect(await disclosedPaths(core, presentation)).toEqual([]);
		});

		// A DCQL path of ['languages', null] (all items) reaches us as 'languages.' after path.join('.').
		it('discloses every SD item for a DCQL "all items" wildcard', async () => {
			const presentation = await applySelectiveDisclosure(credential, ['languages.']);

			expect(await disclosedPaths(core, presentation)).toEqual(['languages.1', 'languages.2']);
		});
	});

	describe('list of SD objects with SD fields', () => {
		it('discloses every item and all their fields when the list is requested', async () => {
			const presentation = await applySelectiveDisclosure(credential, ['degrees']);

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
			const presentation = await applySelectiveDisclosure(credential, ['degrees.1']);

			expect(await disclosedPaths(core, presentation)).toEqual(['degrees.1', 'degrees.1.type']);
			expect(await disclosedClaims(core, presentation)).toEqual({
				...UNDISCLOSED_CLAIMS,
				degrees: [{ type: 'MSc', university: 'LU' }],
			});
		});

		it('discloses the item, but only the requested field, when a field of an item is requested', async () => {
			const presentation = await applySelectiveDisclosure(credential, ['degrees.0.type']);

			expect(await disclosedPaths(core, presentation)).toEqual(['degrees.0', 'degrees.0.type']);
			expect(await disclosedClaims(core, presentation)).toEqual({
				...UNDISCLOSED_CLAIMS,
				degrees: [{ type: 'BSc', university: 'KTH' }],
			});
		});

		// A DCQL path of ['degrees', null, 'type'] reaches us as 'degrees..type' after path.join('.').
		it('discloses the field in every item for a DCQL "all items" wildcard', async () => {
			const presentation = await applySelectiveDisclosure(credential, ['degrees..type']);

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
			const presentation = await applySelectiveDisclosure(credential, ['address']);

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
				address: { street: 'Main St', country: 'SE', geo: { lat: 59.3, lng: 18.1 } },
			});
		});

		it('discloses the parent and only the requested child when a child is requested', async () => {
			const presentation = await applySelectiveDisclosure(credential, ['address.street']);

			expect(await disclosedPaths(core, presentation)).toEqual(['address', 'address.street']);
			expect(await disclosedClaims(core, presentation)).toEqual({
				...UNDISCLOSED_CLAIMS,
				address: { street: 'Main St' },
			});
		});

		it('discloses several requested children', async () => {
			const presentation = await applySelectiveDisclosure(credential, ['address.street', 'address.country']);

			expect(await disclosedPaths(core, presentation)).toEqual([
				'address',
				'address.country',
				'address.street',
			]);
		});

		it('discloses every ancestor and only the requested leaf when a deep child is requested', async () => {
			const presentation = await applySelectiveDisclosure(credential, ['address.geo.lat']);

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
			const presentation = await applySelectiveDisclosure(credential, ['address.geo']);

			expect(await disclosedPaths(core, presentation)).toEqual([
				'address',
				'address.geo',
				'address.geo.lat',
				'address.geo.lng',
			]);
		});

		it('discloses the whole object when both it and one of its children are requested', async () => {
			const presentation = await applySelectiveDisclosure(credential, ['address.street', 'address']);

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

	it('discloses exactly the union of several unrelated requests', async () => {
		const presentation = await applySelectiveDisclosure(credential, [
			'given_name',
			'nationalities',
			'languages.2',
			'address.street',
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
		new TextEncoder().encode(JSON.stringify({ alg: 'ES256', x5c: ['MIIBfakeCert'] })),
	);
	return `${header}.eyJzdWIiOiJ0ZXN0In0.signature`;
}

/**
 * Runs applySelectiveDisclosure and returns the frame it passed to present().
 */
async function presentedFrame(claims: string[]): Promise<Record<string, unknown>> {
	const present = vi.fn().mockResolvedValue('presented-sd-jwt');
	mockFromEncode.mockResolvedValue({ present, presentableKeys: vi.fn().mockResolvedValue([]) });

	await applySelectiveDisclosure('header.payload.sig~disclosure1~', claims);

	return present.mock.calls[0][0];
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
			'age.over_18': true,
			address: { street: 'Main St', country: 'SE', geo: { lat: 59.3, lng: 18.1 } },
			nationalities: ['SE', 'DE'],
			languages: ['sv', 'en', 'de'],
			degrees: [
				{ type: 'BSc', university: 'KTH' },
				{ type: 'MSc', university: 'LU' },
			],
		},
		{
			_sd: ['given_name', 'age.over_18', 'address', 'nationalities'],
			address: { _sd: ['street', 'country', 'geo'], geo: { _sd: ['lat', 'lng'] } },
			languages: { _sd: [1, 2] },
			degrees: { _sd: [0, 1], 0: { _sd: ['type'] }, 1: { _sd: ['type'] } },
		},
	);
}

/**
 * Decodes a presented SD-JWT and returns the paths of the disclosures it carries, sorted.
 */
async function disclosedPaths(core: SdJwtCore, presentation: string): Promise<string[]> {
	const sdJwt = await core.SdJwt.fromEncode(presentation, sha256);
	return sdJwt.presentableKeys(sha256);
}

/**
 * Decodes a presented SD-JWT and returns the claims its disclosures reveal.
 */
async function disclosedClaims(core: SdJwtCore, presentation: string): Promise<Record<string, unknown>> {
	const sdJwt = await core.SdJwt.fromEncode(presentation, sha256);
	return sdJwt.getClaims(sha256);
}

async function sha256(data: string | ArrayBuffer, alg: string): Promise<Uint8Array> {
	const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data);
	return new Uint8Array(await crypto.subtle.digest(alg, bytes));
}
