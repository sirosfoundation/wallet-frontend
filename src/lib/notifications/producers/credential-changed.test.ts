import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VerifiableCredentialFormat } from 'wallet-common';
import type { ParsedCredential, ParsingEngineI } from 'wallet-common';
import type { DiffInput } from '@/lib/verifiable-credentials';
import type { CurrentSchema } from '@/services/WalletStateSchema';
import { NotificationSubjectKind, NotificationType } from '../resources';
import { credentialChangedNotification } from './credential-changed';

const NOW = new Date('2026-12-21T12:00:00.500Z');
const PID_VCT = 'urn:eudi:pid:1';
const ISSUER = 'https://issuer.example.com';

describe('credentialChangedNotification', () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(NOW);
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('builds a notification for the new batch', async () => {
		const notification = await credentialChangedNotification({
			oldCredential: storedCredential(),
			newBatchId: 1234,
			newCredential: sdJwt({ given_name: 'Bob' }),
			parsingEngine: parsingEngineFor(sdJwt({ given_name: 'Alice' })),
		});

		expect(notification).toEqual({
			id: expect.any(String),
			type: NotificationType.CREDENTIAL_CHANGED,
			createdAt: Math.floor(NOW.getTime() / 1000),
			subject: { kind: NotificationSubjectKind.CREDENTIAL, id: '1234' },
			payload: {
				changes: [{ path: ['given_name'], before: 'Alice', after: 'Bob' }],
			},
		});
	});

	it('gives every notification its own id', async () => {
		const args = {
			oldCredential: storedCredential(),
			newBatchId: 1,
			newCredential: sdJwt({ given_name: 'Bob' }),
			parsingEngine: parsingEngineFor(sdJwt({ given_name: 'Alice' })),
		};

		const first = await credentialChangedNotification(args);
		const second = await credentialChangedNotification(args);

		expect(first?.id).not.toBe(second?.id);
	});

	it('returns nothing when no user data changed', async () => {
		const notification = await credentialChangedNotification({
			oldCredential: storedCredential(),
			newBatchId: 1,
			newCredential: sdJwt({ given_name: 'Alice', iat: 2000 }),
			parsingEngine: parsingEngineFor(sdJwt({ given_name: 'Alice', iat: 1000 })),
		});

		expect(notification).toBeUndefined();
	});

	it('parses the stored credential with its own issuer and configuration', async () => {
		const parsingEngine = parsingEngineFor(sdJwt({ given_name: 'Alice' }));

		await credentialChangedNotification({
			oldCredential: storedCredential({
				data: 'old-raw-credential',
				credentialIssuerIdentifier: 'https://old-issuer.example.com',
				credentialConfigurationId: 'old-config',
			}),
			newBatchId: 1,
			newCredential: sdJwt({ given_name: 'Bob' }),
			parsingEngine,
		});

		expect(parsingEngine.parse).toHaveBeenCalledWith({
			rawCredential: 'old-raw-credential',
			credentialIssuer: {
				credentialIssuerIdentifier: 'https://old-issuer.example.com',
				credentialConfigurationId: 'old-config',
			},
		});
	});

	it('still notifies when the stored credential is missing', async () => {
		const notification = await credentialChangedNotification({
			oldCredential: undefined,
			newBatchId: 1,
			newCredential: sdJwt({ given_name: 'Bob' }),
			parsingEngine: parsingEngineFor(sdJwt({})),
		});

		expect(notification?.payload).toEqual({ error: 'parse-failed' });
	});

	it('still notifies when the stored credential does not parse', async () => {
		const parsingEngine: ParsingEngineI = {
			register: vi.fn(),
			parse: vi.fn().mockResolvedValue({ success: false, error: 'broken' }),
		};

		const notification = await credentialChangedNotification({
			oldCredential: storedCredential(),
			newBatchId: 1,
			newCredential: sdJwt({ given_name: 'Bob' }),
			parsingEngine,
		});

		expect(notification?.payload).toEqual({ error: 'parse-failed' });
	});

	it('still notifies with the diff error when the credentials cannot be compared', async () => {
		const notification = await credentialChangedNotification({
			oldCredential: storedCredential(),
			newBatchId: 1,
			newCredential: sdJwt({ given_name: 'Bob' }, { vct: 'urn:other' }),
			parsingEngine: parsingEngineFor(sdJwt({ given_name: 'Alice' })),
		});

		expect(notification?.payload).toEqual({ error: 'type-mismatch' });
	});

	it('uses the stored format for the old credential', async () => {
		const notification = await credentialChangedNotification({
			oldCredential: storedCredential({ format: VerifiableCredentialFormat.MSO_MDOC }),
			newBatchId: 1,
			newCredential: sdJwt({ given_name: 'Bob' }),
			parsingEngine: parsingEngineFor(sdJwt({ given_name: 'Alice' })),
		});

		expect(notification?.payload).toEqual({ error: 'format-mismatch' });
	});
});

function storedCredential(
	overrides: Partial<CurrentSchema.WalletStateCredential> = {},
): CurrentSchema.WalletStateCredential {
	return {
		credentialId: 1,
		format: VerifiableCredentialFormat.DC_SDJWT,
		data: 'raw-credential',
		kid: 'kid',
		instanceId: 0,
		batchId: 1,
		credentialIssuerIdentifier: ISSUER,
		credentialConfigurationId: 'pid',
		...overrides,
	} as CurrentSchema.WalletStateCredential;
}

function parsingEngineFor({ parsedCredential }: DiffInput): ParsingEngineI {
	return {
		register: vi.fn(),
		parse: vi.fn().mockResolvedValue({ success: true, value: parsedCredential }),
	};
}

function sdJwt(
	signedClaims: Record<string, unknown>,
	{ vct = PID_VCT }: { vct?: string } = {},
): DiffInput {
	const format = VerifiableCredentialFormat.DC_SDJWT;
	const parsedCredential = {
		metadata: {
			credential: { format, vct, TypeMetadata: {} },
			issuer: { id: ISSUER, name: ISSUER },
		},
		validityInfo: {},
		signedClaims,
	} as unknown as ParsedCredential;

	return { format, parsedCredential };
}
