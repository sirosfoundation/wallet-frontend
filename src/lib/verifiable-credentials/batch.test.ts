import { beforeEach, describe, expect, it, vi } from 'vitest';
import { VerifiableCredentialFormat } from 'wallet-common';
import type { ParsedCredential, ParsingEngineI } from 'wallet-common';
import { deriveHolderKidFromCredential, inferFormatFromCredential } from './utils';
import { groupByConfiguration, prepareBatch } from './batch';

vi.mock('./utils', async (importOriginal) => ({
	...await importOriginal<typeof import('./utils')>(),
	deriveHolderKidFromCredential: vi.fn(),
	inferFormatFromCredential: vi.fn(),
}));

const PID_VCT = 'urn:eudi:pid:1';
const ISSUER = 'https://issuer.example.com';

describe('groupByConfiguration', () => {
	it('groups credentials by their configuration', () => {
		const batches = groupByConfiguration([
			issued('a1', { credentialConfigurationId: 'a' }),
			issued('b1', { credentialConfigurationId: 'b' }),
			issued('a2', { credentialConfigurationId: 'a' }),
		], 'fallback');

		expect([...batches.keys()]).toEqual(['a', 'b']);
		expect(batches.get('a')?.map((c) => c.credential)).toEqual(['a1', 'a2']);
		expect(batches.get('b')?.map((c) => c.credential)).toEqual(['b1']);
	});

	it('uses the fallback for credentials without a configuration', () => {
		const batches = groupByConfiguration([
			issued('x1'),
			issued('x2'),
		], 'fallback');

		expect([...batches.keys()]).toEqual(['fallback']);
		expect(batches.get('fallback')).toHaveLength(2);
	});

	it('returns no batches for no credentials', () => {
		expect(groupByConfiguration([], 'fallback').size).toBe(0);
	});
});

describe('prepareBatch', () => {
	beforeEach(() => {
		vi.mocked(deriveHolderKidFromCredential).mockReset().mockResolvedValue('holder-kid');
		vi.mocked(inferFormatFromCredential).mockReset();
	});

	it('builds a storage entry per credential', async () => {
		const { credentialsToStore } = await prepareBatch(
			[issued('c0', { format: VerifiableCredentialFormat.DC_SDJWT }), issued('c1', { format: VerifiableCredentialFormat.DC_SDJWT })],
			options(parsingEngine(() => sdJwt({ given_name: 'Alice' }))),
		);

		expect(credentialsToStore).toEqual([
			{
				data: 'c0',
				format: VerifiableCredentialFormat.DC_SDJWT,
				kid: 'holder-kid',
				batchId: 7,
				credentialIssuerIdentifier: ISSUER,
				credentialConfigurationId: 'pid',
				instanceId: 0,
			},
			{
				data: 'c1',
				format: VerifiableCredentialFormat.DC_SDJWT,
				kid: 'holder-kid',
				batchId: 7,
				credentialIssuerIdentifier: ISSUER,
				credentialConfigurationId: 'pid',
				instanceId: 1,
			},
		]);
	});

	it('infers the format when the issuer did not send one', async () => {
		vi.mocked(inferFormatFromCredential).mockReturnValue(VerifiableCredentialFormat.DC_SDJWT);

		const { credentialsToStore } = await prepareBatch(
			[issued('c0')],
			options(parsingEngine(() => sdJwt({ given_name: 'Alice' }))),
		);

		expect(inferFormatFromCredential).toHaveBeenCalledWith('c0');
		expect(credentialsToStore[0].format).toBe(VerifiableCredentialFormat.DC_SDJWT);
	});

	it('leaves the kid empty for formats without a holder key lookup', async () => {
		const { credentialsToStore } = await prepareBatch(
			[issued('c0', { format: VerifiableCredentialFormat.VCDM2_JOSE })],
			options(parsingEngine(() => vcdm2({ name: 'Alice' }))),
		);

		expect(deriveHolderKidFromCredential).not.toHaveBeenCalled();
		expect(credentialsToStore[0].kid).toBe('');
	});

	it('rejects a batch with mixed formats', async () => {
		await expect(prepareBatch(
			[
				issued('c0', { format: VerifiableCredentialFormat.DC_SDJWT }),
				issued('c1', { format: VerifiableCredentialFormat.MSO_MDOC }),
			],
			options(parsingEngine(() => sdJwt({}))),
		)).rejects.toThrow('Mixed credential formats');
	});

	it('parses every credential with the issuer and configuration', async () => {
		const engine = parsingEngine(() => sdJwt({ given_name: 'Alice' }));

		await prepareBatch(
			[issued('c0', { format: VerifiableCredentialFormat.DC_SDJWT }), issued('c1', { format: VerifiableCredentialFormat.DC_SDJWT })],
			options(engine),
		);

		expect(engine.parse).toHaveBeenCalledTimes(2);
		expect(engine.parse).toHaveBeenCalledWith({
			rawCredential: 'c1',
			credentialIssuer: {
				credentialIssuerIdentifier: ISSUER,
				credentialConfigurationId: 'pid',
			},
		});
	});

	it('rejects a batch with a credential that does not parse', async () => {
		const engine: ParsingEngineI = {
			register: vi.fn(),
			parse: vi.fn()
				.mockResolvedValueOnce({ success: true, value: sdJwt({}) })
				.mockResolvedValueOnce({ success: false, error: 'broken' }),
		};

		await expect(prepareBatch(
			[issued('c0', { format: VerifiableCredentialFormat.DC_SDJWT }), issued('c1', { format: VerifiableCredentialFormat.DC_SDJWT })],
			options(engine),
		)).rejects.toThrow('Credential parsing failed: broken');
	});

	it('rejects a batch whose credentials hold different user data', async () => {
		const claims = [{ given_name: 'Alice' }, { given_name: 'Bob' }];
		let call = 0;

		await expect(prepareBatch(
			[issued('c0', { format: VerifiableCredentialFormat.DC_SDJWT }), issued('c1', { format: VerifiableCredentialFormat.DC_SDJWT })],
			options(parsingEngine(() => sdJwt(claims[call++]))),
		)).rejects.toThrow('Credentials in a batch have different claims');
	});

	it('accepts a batch whose credentials differ only in technical claims', async () => {
		const claims = [
			{ given_name: 'Alice', iat: 1000, cnf: { jwk: { x: 'a' } } },
			{ given_name: 'Alice', iat: 1001, cnf: { jwk: { x: 'b' } } },
		];
		let call = 0;

		const prepared = await prepareBatch(
			[issued('c0', { format: VerifiableCredentialFormat.DC_SDJWT }), issued('c1', { format: VerifiableCredentialFormat.DC_SDJWT })],
			options(parsingEngine(() => sdJwt(claims[call++]))),
		);

		expect(prepared.credentialsToStore.map((c) => c.data)).toEqual(['c0', 'c1']);
		expect(prepared.parsedCredential.signedClaims).toEqual(claims[0]);
	});

	it('rejects a batch whose credentials are of different types', async () => {
		const types = [PID_VCT, 'urn:other'];
		let call = 0;

		await expect(prepareBatch(
			[issued('c0', { format: VerifiableCredentialFormat.DC_SDJWT }), issued('c1', { format: VerifiableCredentialFormat.DC_SDJWT })],
			options(parsingEngine(() => sdJwt({}, types[call++]))),
		)).rejects.toThrow("Credentials in a batch don't match: type-mismatch");
	});

	it('returns the first parsed credential and its warnings', async () => {
		const first = { ...sdJwt({ given_name: 'Alice' }), warnings: [{ code: 'w1' }] } as unknown as ParsedCredential;
		const second = sdJwt({ given_name: 'Alice' });
		const results = [first, second];
		let call = 0;

		const prepared = await prepareBatch(
			[issued('c0', { format: VerifiableCredentialFormat.DC_SDJWT }), issued('c1', { format: VerifiableCredentialFormat.DC_SDJWT })],
			options(parsingEngine(() => results[call++])),
		);

		expect(prepared.parsedCredential).toBe(first);
		expect(prepared.warnings).toEqual([{ code: 'w1' }]);
	});

	it('returns no warnings when the parser reports none', async () => {
		const prepared = await prepareBatch(
			[issued('c0', { format: VerifiableCredentialFormat.DC_SDJWT })],
			options(parsingEngine(() => sdJwt({}))),
		);

		expect(prepared.warnings).toEqual([]);
	});
});

function issued(
	credential: string,
	overrides: { format?: string; credentialConfigurationId?: string } = {},
) {
	return { credential, ...overrides };
}

function options(parsingEngine: ParsingEngineI) {
	return {
		batchId: 7,
		credentialIssuer: ISSUER,
		credentialConfigurationId: 'pid',
		parsingEngine,
	};
}

function parsingEngine(next: () => ParsedCredential): ParsingEngineI {
	return {
		register: vi.fn(),
		parse: vi.fn(async () => ({ success: true as const, value: next() })),
	};
}

function sdJwt(signedClaims: Record<string, unknown>, vct = PID_VCT): ParsedCredential {
	return parsedCredential(VerifiableCredentialFormat.DC_SDJWT, { vct }, signedClaims);
}

function vcdm2(credentialSubject: Record<string, unknown>): ParsedCredential {
	return parsedCredential(
		VerifiableCredentialFormat.VCDM2_JOSE,
		{ type: ['VerifiableCredential'] },
		{ credentialSubject },
	);
}

function parsedCredential(
	format: VerifiableCredentialFormat,
	identity: { vct: string } | { type: string[] },
	signedClaims: Record<string, unknown>,
): ParsedCredential {
	return {
		metadata: {
			credential: { format, ...identity, TypeMetadata: {} },
			issuer: { id: ISSUER, name: ISSUER },
		},
		validityInfo: {},
		signedClaims,
	} as unknown as ParsedCredential;
}
