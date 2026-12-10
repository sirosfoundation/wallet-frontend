import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { decodeJwt, decodeProtectedHeader } from 'jose';
import SessionContext from '@/context/SessionContext';
import StatusContext from '@/context/StatusContext';
import { ZkpServiceContext } from '@/context/ZkpServiceContext';

import {
	useOIDFlowSignHandler,
	type OIDFlowSignResponse,
} from './useOIDFlowSignHandler';

const mockPost = vi.fn();

vi.mock('@/api', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/api')>()),
	useApi: () => ({
		post: mockPost,
		authTokens: { ensureBackendToken: async () => ({ raw: 'test-token' }) },
	}),
}));

vi.mock('@/config', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/config')>()),
	WIA_ENABLED: true,
	BACKEND_URL: 'https://wallet-provider.example',
}));

vi.mock('./useHttpClient', () => ({
	useHttpClient: () => ({ post: mockPost }),
}));

const { wscdMock } = vi.hoisted(() => ({
	wscdMock: {
		signSdJwtPresentation: vi.fn(),
		signVcdm2Presentation: vi.fn(),
		generateDeviceResponse: vi.fn(),
		generateDeviceResponseForDCAPI: vi.fn(),
		generateDeviceResponseWithProximity: vi.fn(),
		signZkpStatement: vi.fn(),
	},
}));

vi.mock('./useWscdManagerClient', () => ({
	useWscdManagerClient: () => wscdMock,
}));

vi.mock('@/context/SessionContext', async () => {
	const { createContext } =
		await vi.importActual<typeof import('react')>('react');
	const { generateKeyPair, exportJWK } =
		await vi.importActual<typeof import('jose')>('jose');
	const { generateRandomIdentifier } = await vi.importActual<
		typeof import('@/lib/utils/generateRandomIdentifier')
	>('@/lib/utils/generateRandomIdentifier');

	// Module-scoped store; each test uses a unique flowId (see note below).
	const store = new Map<
		string,
		{ dpopKeyId: string; keyPair: unknown; wia?: string }
	>();
	const oidFlowClientAuthMaterialManager = {
		async getAuthMaterial(flowId: string) {
			const existing = store.get(flowId);
			if (existing) return existing;
			const { privateKey, publicKey } = await generateKeyPair('ES256', {
				extractable: true,
			});
			const material = {
				dpopKeyId: generateRandomIdentifier(16),
				keyPair: { privateKey, publicKeyJwk: await exportJWK(publicKey) },
			};
			store.set(flowId, material);
			return material;
		},
		attachWia(flowId: string, wia: string) {
			const existing = store.get(flowId);
			if (existing) existing.wia = wia;
		},
	};

	return {
		default: createContext({
			keystore: {},
			authTokens: { ensureBackendToken: async () => ({ raw: 'test-token' }) },
			oidFlowClientAuthMaterialManager,
		}),
	};
});

vi.mock('@/context/StatusContext', async () => {
	const { createContext } =
		await vi.importActual<typeof import('react')>('react');
	return { default: createContext({ isOnline: true }) };
});

function primeWiaResponses() {
	mockPost
		.mockResolvedValueOnce({ data: { challenge: 'test-challenge' } })
		.mockResolvedValueOnce({
			data: { wallet_instance_attestation: 'signed.wia.jwt' },
		});
}

function renderSignHandler() {
	// The hook reads the ZKP service from its context, so even the sign_client_auth
	// cases need one; null is the shape of a deployment with no presenter.
	const wrapper = ({ children }: { children: React.ReactNode }) => (
		<ZkpServiceContext.Provider value={{ zkpService: null } as any}>
			{children}
		</ZkpServiceContext.Provider>
	);
	return renderHook(() => useOIDFlowSignHandler(), { wrapper });
}

describe('useOIDFlowSignHandler / sign_client_auth', () => {
	beforeEach(() => {
		mockPost.mockReset();
	});

	// The per-flow key store is module-scoped and never cleared between tests,
	// so every test uses its own flowId to avoid reusing a prior test's cached
	// key + WIA.

	it('returns a client-held DPoP proof + WIA + fresh attestation PoP when enabled', async () => {
		primeWiaResponses();
		const { result } = renderSignHandler();

		let res: OIDFlowSignResponse | undefined;
		await act(async () => {
			res = await result.current.handleSignRequest({
				flowId: 'flow-full',
				action: 'sign_client_auth',
				params: {
					issuer: 'https://wallet.example.com/cb',
					audience: 'https://as.example.com',
					htm: 'POST',
					htu: 'https://as.example.com/token',
				},
			});
		});

		expect(res?.dpopKeyId).toBeTruthy();
		expect(res?.dpopProof).toBeTruthy();
		expect(res?.clientAttestation).toBe('signed.wia.jwt');
		expect(res?.clientAttestationPoP).toBeTruthy();

		// per-flow attestation PoP: iss = client_id, aud = the AS.
		const pop = decodeJwt(res!.clientAttestationPoP!);
		expect(pop.iss).toBe('https://wallet.example.com/cb');
		expect(pop.aud).toBe('https://as.example.com');
	});

	it('binds the WIA cnf key to the DPoP proof key (cnf == DPoP key, gap 1a)', async () => {
		primeWiaResponses();
		const { result } = renderSignHandler();

		let res: OIDFlowSignResponse | undefined;
		await act(async () => {
			res = await result.current.handleSignRequest({
				flowId: 'flow-1a',
				action: 'sign_client_auth',
				params: {
					issuer: 'https://wallet.example.com/cb',
					audience: 'https://as.example.com',
					htm: 'POST',
					htu: 'https://as.example.com/token',
				},
			});
		});

		// The key that signs the DPoP proof...
		const dpopJwk = decodeProtectedHeader(res!.dpopProof!).jwk;
		// ...must be the same key the WIA was bound to (the WIA-request PoP,
		// posted to /wallet-provider/wia/generate, carries that key in its jwk
		// header).
		const [, generateBody] = mockPost.mock.calls[1];
		const wiaRequestJwk = decodeProtectedHeader(generateBody.pop).jwk;
		expect(dpopJwk).toEqual(wiaRequestJwk);
	});

	it('reuses the flow WIA but mints a fresh DPoP proof + PoP per request (gap 1b)', async () => {
		primeWiaResponses();
		const { result } = renderSignHandler();

		const req = {
			flowId: 'flow-1b',
			action: 'sign_client_auth' as const,
			params: {
				issuer: 'https://wallet.example.com/cb',
				audience: 'https://as.example.com',
				htm: 'POST',
				htu: 'https://as.example.com/token',
			},
		};

		let first: OIDFlowSignResponse | undefined;
		let second: OIDFlowSignResponse | undefined;
		await act(async () => {
			first = await result.current.handleSignRequest(req);
			second = await result.current.handleSignRequest(req);
		});

		// Same flow key + WIA reused (only one challenge/generate round-trip)...
		expect(first?.dpopKeyId).toBe(second?.dpopKeyId);
		expect(first?.clientAttestation).toBe(second?.clientAttestation);
		expect(mockPost).toHaveBeenCalledTimes(2);

		// ...but every proof and PoP is freshly signed (distinct jti).
		expect(decodeJwt(first!.dpopProof!).jti).not.toBe(
			decodeJwt(second!.dpopProof!).jti,
		);
		expect(decodeJwt(first!.clientAttestationPoP!).jti).not.toBe(
			decodeJwt(second!.clientAttestationPoP!).jti,
		);
	});

	it('addresses the WIA-request PoP to the wallet provider (BACKEND_URL), not the AS', async () => {
		primeWiaResponses();
		const { result } = renderSignHandler();

		await act(async () => {
			await result.current.handleSignRequest({
				flowId: 'flow-wia-aud',
				action: 'sign_client_auth',
				params: {
					issuer: 'https://wallet.example.com/cb',
					audience: 'https://as.example.com',
					htm: 'POST',
					htu: 'https://as.example.com/token',
				},
			});
		});

		expect(mockPost).toHaveBeenNthCalledWith(
			1,
			'https://wallet-provider.example/wallet-provider/wia/challenge',
			{},
			{ Authorization: 'Bearer test-token' },
		);
		const [path, body] = mockPost.mock.calls[1];
		expect(path).toBe(
			'https://wallet-provider.example/wallet-provider/wia/generate',
		);
		expect(decodeJwt(body.pop).aud).toBe('https://wallet-provider.example');
	});

	it('carries ath and dpop_nonce in the DPoP proof when the engine supplies them', async () => {
		const { result } = renderSignHandler();

		let res: OIDFlowSignResponse | undefined;
		await act(async () => {
			res = await result.current.handleSignRequest({
				flowId: 'flow-ath',
				action: 'sign_client_auth',
				// resource request: DPoP proof only (no audience), with ath + nonce.
				params: {
					htm: 'GET',
					htu: 'https://issuer.example.com/credential',
					ath: 'access-token-hash',
					dpopNonce: 'server-nonce',
				},
			});
		});

		const proof = decodeJwt(res!.dpopProof!);
		expect(proof.htm).toBe('GET');
		expect(proof.ath).toBe('access-token-hash');
		expect(proof.nonce).toBe('server-nonce');
		expect(res?.clientAttestation).toBeUndefined();
		expect(mockPost).not.toHaveBeenCalled();
	});

	it('returns a WIA but no DPoP proof when the engine asks for attestation only', async () => {
		primeWiaResponses();
		const { result } = renderSignHandler();

		let res: OIDFlowSignResponse | undefined;
		await act(async () => {
			res = await result.current.handleSignRequest({
				flowId: 'flow-wia-only',
				action: 'sign_client_auth',
				params: {
					issuer: 'https://wallet.example.com/cb',
					audience: 'https://as.example.com',
				},
			});
		});

		expect(res?.dpopKeyId).toBeTruthy();
		expect(res?.dpopProof).toBeUndefined();
		expect(res?.clientAttestation).toBe('signed.wia.jwt');
	});

	it('still returns the DPoP proof (no attestation) when the WIA request fails', async () => {
		// challenge resolves without a challenge -> requestWIA returns undefined.
		mockPost.mockResolvedValueOnce({ data: {} });
		const { result } = renderSignHandler();

		let res: OIDFlowSignResponse | undefined;
		await act(async () => {
			res = await result.current.handleSignRequest({
				flowId: 'flow-degrade',
				action: 'sign_client_auth',
				params: {
					issuer: 'https://wallet.example.com/cb',
					audience: 'https://as.example.com',
					htm: 'POST',
					htu: 'https://as.example.com/token',
				},
			});
		});

		expect(res?.dpopKeyId).toBeTruthy();
		expect(res?.dpopProof).toBeTruthy();
		expect(res?.clientAttestation).toBeUndefined();
		expect(res?.clientAttestationPoP).toBeUndefined();
	});

	it('uses a distinct client-held key per flow', async () => {
		const { result } = renderSignHandler();

		let a: OIDFlowSignResponse | undefined;
		let b: OIDFlowSignResponse | undefined;
		await act(async () => {
			a = await result.current.handleSignRequest({
				flowId: 'flow-a',
				action: 'sign_client_auth',
				params: { htm: 'POST', htu: 'https://as.example.com/token' },
			});
			b = await result.current.handleSignRequest({
				flowId: 'flow-b',
				action: 'sign_client_auth',
				params: { htm: 'POST', htu: 'https://as.example.com/token' },
			});
		});

		expect(a?.dpopKeyId).not.toBe(b?.dpopKeyId);
		expect(decodeProtectedHeader(a!.dpopProof!).jwk).not.toEqual(
			decodeProtectedHeader(b!.dpopProof!).jwk,
		);
	});
});

const VCDM2_CONTEXT = 'https://www.w3.org/ns/credentials/v2';

function enc(value: object): string {
	const bytes = new TextEncoder().encode(JSON.stringify(value));
	let binary = '';
	for (const b of bytes) binary += String.fromCharCode(b);
	return btoa(binary)
		.replace(/\+/g, '-')
		.replace(/\//g, '_')
		.replace(/=+$/, '');
}

const vcdm2Credential = {
	'@context': [VCDM2_CONTEXT],
	type: ['VerifiableCredential', 'DiplomaCredential'],
	issuer: 'did:example:issuer',
	credentialSubject: { id: 'did:example:subject' },
};

/** A VCDM 2.0 credential with an enveloping JOSE proof. */
const envelopedVcdm2 = `${enc({ alg: 'ES256', typ: 'vc+jwt' })}.${enc(vcdm2Credential)}.sig`;

/** The same credential secured with an embedded Data Integrity proof. */
const ldpVcdm2 = JSON.stringify({
	...vcdm2Credential,
	proof: {
		type: 'DataIntegrityProof',
		cryptosuite: 'ecdsa-rdfc-2019',
		verificationMethod: 'did:example:issuer#key-1',
		proofPurpose: 'assertionMethod',
		proofValue: 'uAAAA',
	},
});

function renderSignHandlerWithKeystore(
	keystore: unknown,
	zkpService: unknown = null,
) {
	const wrapper = ({ children }: { children: React.ReactNode }) => (
		<StatusContext.Provider value={{ isOnline: true } as any}>
			<SessionContext.Provider value={{ keystore } as any}>
				<ZkpServiceContext.Provider value={{ zkpService } as any}>
					{children}
				</ZkpServiceContext.Provider>
			</SessionContext.Provider>
		</StatusContext.Provider>
	);

	return renderHook(() => useOIDFlowSignHandler(), { wrapper });
}

const baseParams = {
	nonce: 'n-1',
	audience: 'https://verifier.example',
};

describe('useOIDFlowSignHandler — VCDM 2.0 presentation', () => {
	beforeEach(() => {
		wscdMock.signVcdm2Presentation
			.mockReset()
			.mockResolvedValue('vcdm2-vp-token');
		wscdMock.signSdJwtPresentation
			.mockReset()
			.mockResolvedValue('sdjwt-vp-token');
	});

	it('routes an enveloped VCDM 2.0 credential to signVcdm2Presentation', async () => {
		const { result } = renderSignHandlerWithKeystore({});

		const response = await result.current.signPresentation({
			...baseParams,
			credentialsToInclude: [
				{
					credentialId: 'c1',
					credentialQueryId: 'q1',
					credentialRaw: envelopedVcdm2,
				},
			],
		});

		expect(wscdMock.signVcdm2Presentation).toHaveBeenCalledTimes(1);
		expect(wscdMock.signSdJwtPresentation).not.toHaveBeenCalled();

		// The raw compact JWS is handed over unchanged, so it can be wrapped
		// as an EnvelopedVerifiableCredential.
		const [{ nonce, audience, verifiableCredentials }] =
			wscdMock.signVcdm2Presentation.mock.calls[0];
		expect(nonce).toBe('n-1');
		expect(audience).toBe('https://verifier.example');
		expect(verifiableCredentials).toEqual([envelopedVcdm2]);

		expect(JSON.parse(response.vpToken!)).toEqual({ q1: ['vcdm2-vp-token'] });
	});

	it('parses a Data Integrity credential into an object before presenting it', async () => {
		const { result } = renderSignHandlerWithKeystore({});

		await result.current.signPresentation({
			...baseParams,
			credentialsToInclude: [
				{
					credentialId: 'c2',
					credentialQueryId: 'q2',
					credentialRaw: ldpVcdm2,
				},
			],
		});

		const [{ verifiableCredentials }] =
			wscdMock.signVcdm2Presentation.mock.calls[0];
		// An object, not the JSON string: embedding the string would
		// double-encode the credential inside the presentation.
		expect(typeof verifiableCredentials[0]).toBe('object');
		expect(verifiableCredentials[0]).toEqual(JSON.parse(ldpVcdm2));
	});

	it('ignores disclosedClaims, which VCDM 2.0 cannot honour', async () => {
		const { result } = renderSignHandlerWithKeystore({});

		await result.current.signPresentation({
			...baseParams,
			credentialsToInclude: [
				{
					credentialId: 'c3',
					credentialQueryId: 'q3',
					credentialRaw: envelopedVcdm2,
					disclosedClaims: [['degree']],
				},
			],
		});

		const [{ verifiableCredentials }] =
			wscdMock.signVcdm2Presentation.mock.calls[0];
		expect(verifiableCredentials).toEqual([envelopedVcdm2]);
	});

	it('still routes SD-JWT credentials to the SD-JWT signer', async () => {
		const { result } = renderSignHandlerWithKeystore({});
		const sdJwt = `${enc({ alg: 'ES256', typ: 'dc+sd-jwt' })}.${enc({ vct: 'x' })}.sig~`;

		await result.current.signPresentation({
			...baseParams,
			credentialsToInclude: [
				{ credentialId: 'c4', credentialQueryId: 'q4', credentialRaw: sdJwt },
			],
		});

		expect(wscdMock.signSdJwtPresentation).toHaveBeenCalledTimes(1);
		expect(wscdMock.signVcdm2Presentation).not.toHaveBeenCalled();
	});

	it('presents several credentials, keyed by their query ids', async () => {
		const { result } = renderSignHandlerWithKeystore({});

		const response = await result.current.signPresentation({
			...baseParams,
			credentialsToInclude: [
				{
					credentialId: 'c5',
					credentialQueryId: 'q5',
					credentialRaw: envelopedVcdm2,
				},
				{
					credentialId: 'c6',
					credentialQueryId: 'q6',
					credentialRaw: ldpVcdm2,
				},
			],
		});

		expect(wscdMock.signVcdm2Presentation).toHaveBeenCalledTimes(2);
		expect(JSON.parse(response.vpToken!)).toEqual({
			q5: ['vcdm2-vp-token'],
			q6: ['vcdm2-vp-token'],
		});
	});

	it('rejects a credential format it cannot present', async () => {
		const { result } = renderSignHandlerWithKeystore({});

		await expect(
			result.current.signPresentation({
				...baseParams,
				credentialsToInclude: [
					{
						credentialId: 'c7',
						credentialQueryId: 'q7',
						credentialRaw: 'not-a-credential',
					},
				],
			}),
		).rejects.toThrow(/Unsupported credential format for presentation signing/);
	});

	it('requires a nonce and an audience', async () => {
		const { result } = renderSignHandlerWithKeystore({});

		await expect(
			result.current.signPresentation({
				audience: 'aud',
				credentialsToInclude: [
					{
						credentialId: 'c',
						credentialQueryId: 'q',
						credentialRaw: envelopedVcdm2,
					},
				],
			}),
		).rejects.toThrow(/Missing audience or nonce/);

		await expect(
			result.current.signPresentation({
				nonce: 'n',
				credentialsToInclude: [
					{
						credentialId: 'c',
						credentialQueryId: 'q',
						credentialRaw: envelopedVcdm2,
					},
				],
			}),
		).rejects.toThrow(/Missing audience or nonce/);
	});

	it('requires at least one credential', async () => {
		const { result } = renderSignHandlerWithKeystore({});

		await expect(
			result.current.signPresentation({
				...baseParams,
				credentialsToInclude: [],
			}),
		).rejects.toThrow(/No credentials to include/);
	});

	it('reports a credential that is missing from the cache', async () => {
		const { result } = renderSignHandlerWithKeystore({});

		await expect(
			result.current.signPresentation({
				...baseParams,
				credentialsToInclude: [{ credentialId: 'c8', credentialQueryId: 'q8' }],
			}),
		).rejects.toThrow(/Credential not in cache: c8/);
	});

	it('reports a credential with no query id', async () => {
		const { result } = renderSignHandlerWithKeystore({});

		await expect(
			result.current.signPresentation({
				...baseParams,
				credentialsToInclude: [
					{ credentialId: 'c9', credentialRaw: envelopedVcdm2 },
				],
			}),
		).rejects.toThrow(/Missing credentialQueryId for credential: c9/);
	});

	it('refuses to sign at all without a keystore', async () => {
		const { result } = renderSignHandlerWithKeystore(undefined);

		await expect(
			result.current.handleSignRequest({
				flowId: 'flow-1',
				action: 'sign_presentation',
				params: {
					...baseParams,
					credentialsToInclude: [
						{
							credentialId: 'c',
							credentialQueryId: 'q',
							credentialRaw: envelopedVcdm2,
						},
					],
				},
			}),
		).rejects.toThrow(/Keystore not available/);
	});

	it('dispatches sign_presentation through handleSignRequest', async () => {
		const { result } = renderSignHandlerWithKeystore({});

		const response = await result.current.handleSignRequest({
			flowId: 'flow-1',
			action: 'sign_presentation',
			params: {
				...baseParams,
				credentialsToInclude: [
					{
						credentialId: 'c',
						credentialQueryId: 'q',
						credentialRaw: envelopedVcdm2,
					},
				],
			},
		});

		expect(wscdMock.signVcdm2Presentation).toHaveBeenCalledTimes(1);
		expect(JSON.parse(response.vpToken!)).toEqual({ q: ['vcdm2-vp-token'] });
	});

	it('rejects an unknown sign action', async () => {
		const { result } = renderSignHandlerWithKeystore({});

		await expect(
			result.current.handleSignRequest({
				flowId: 'flow-1',
				action: 'something_else' as any,
				params: {},
			}),
		).rejects.toThrow(/Unknown sign action/);
	});
});

/**
 * DIIP v5 carries VCDM 2.0 inside an SD-JWT: a VCDM 2.0 body with no `vct`
 * and a trailing tilde.
 *
 * `vc+sd-jwt` is VC-JOSE-COSE's media type for a VCDM 2.0 credential secured
 * as an SD-JWT; an IETF SD-JWT VC is `dc+sd-jwt`. So a verifier requesting
 * `vc+sd-jwt` expects a VCDM 2.0 VerifiablePresentation, not a bare SD-JWT
 * with a key-binding JWT.
 */
describe('useOIDFlowSignHandler — VCDM 2.0 carried in an SD-JWT', () => {
	const vcdm2SdJwt = `${enc({ alg: 'ES256', typ: 'vc+sd-jwt' })}.${enc(vcdm2Credential)}.sig~`;

	beforeEach(() => {
		wscdMock.signVcdm2Presentation
			.mockReset()
			.mockResolvedValue('vcdm2-vp-token');
		wscdMock.signSdJwtPresentation
			.mockReset()
			.mockResolvedValue('sdjwt-vp-token');
	});

	it('presents it as a VCDM 2.0 presentation, not through the SD-JWT signer', async () => {
		const { result } = renderSignHandlerWithKeystore({});

		const response = await result.current.signPresentation({
			...baseParams,
			credentialsToInclude: [
				{
					credentialId: 'c1',
					credentialQueryId: 'q1',
					credentialRaw: vcdm2SdJwt,
				},
			],
		});

		expect(wscdMock.signVcdm2Presentation).toHaveBeenCalledTimes(1);
		expect(wscdMock.signSdJwtPresentation).not.toHaveBeenCalled();
		expect(JSON.parse(response.vpToken!)).toEqual({ q1: ['vcdm2-vp-token'] });
	});

	it('hands over the raw SD-JWT unchanged, so it can be enveloped', async () => {
		const { result } = renderSignHandlerWithKeystore({});

		await result.current.signPresentation({
			...baseParams,
			credentialsToInclude: [
				{
					credentialId: 'c2',
					credentialQueryId: 'q2',
					credentialRaw: vcdm2SdJwt,
				},
			],
		});

		// The compact SD-JWT goes through as a string: wallet-common wraps it
		// as an EnvelopedVerifiableCredential naming `application/vc+sd-jwt`.
		const [{ verifiableCredentials }] =
			wscdMock.signVcdm2Presentation.mock.calls[0];
		expect(verifiableCredentials).toEqual([vcdm2SdJwt]);
	});

	it('still routes a dc+sd-jwt credential to the SD-JWT signer', async () => {
		// The other side of the line: an IETF SD-JWT VC keeps its key-binding
		// presentation, which is what its own spec defines.
		const { result } = renderSignHandlerWithKeystore({});
		const sdJwtVc = `${enc({ alg: 'ES256', typ: 'dc+sd-jwt' })}.${enc({ vct: 'urn:eduid' })}.sig~`;

		await result.current.signPresentation({
			...baseParams,
			credentialsToInclude: [
				{ credentialId: 'c3', credentialQueryId: 'q3', credentialRaw: sdJwtVc },
			],
		});

		expect(wscdMock.signSdJwtPresentation).toHaveBeenCalledTimes(1);
		expect(wscdMock.signVcdm2Presentation).not.toHaveBeenCalled();
	});
});

describe('useOIDFlowSignHandler - mdoc presentation', () => {
	// base64url of CBOR bytes starting A2 6A, which is what detectCredentialFormat
	// looks at. The body is never parsed here: the WSCD call is mocked.
	const mdocCredential = 'omoBAgMEBQYHCAk';
	const RESPONSE_URI = 'https://verifier.example/response';

	beforeEach(() => {
		wscdMock.generateDeviceResponse
			.mockReset()
			.mockResolvedValue(new Uint8Array([1, 2, 3]));
		wscdMock.generateDeviceResponseForDCAPI
			.mockReset()
			.mockResolvedValue(new Uint8Array([4, 5, 6]));
	});

	function presentMdoc(
		params: Record<string, unknown>,
		disclosedClaims: unknown = [['org.iso.18013.5.1', 'family_name']],
	) {
		const { result } = renderSignHandlerWithKeystore({});
		return result.current.signPresentation({
			...baseParams,
			...params,
			credentialsToInclude: [
				{
					credentialId: 'm1',
					credentialQueryId: 'q1',
					credentialRaw: mdocCredential,
					disclosedClaims,
				},
			],
		} as never);
	}

	// An mdoc namespace carries dots of its own, so a flattened claim path
	// cannot be split back into namespace and element reliably. The path has to
	// reach the WSCD as the pair it already is.
	it('hands claim paths to the WSCD as namespace/element pairs', async () => {
		await presentMdoc({ responseUri: RESPONSE_URI }, [
			['org.iso.18013.5.1', 'family_name'],
			['org.iso.18013.5.1', 'given_name'],
		]);

		const [{ credential, disclosedClaims }] =
			wscdMock.generateDeviceResponse.mock.calls[0];
		expect(credential).toBe(mdocCredential);
		expect(disclosedClaims).toEqual([
			['org.iso.18013.5.1', 'family_name'],
			['org.iso.18013.5.1', 'given_name'],
		]);
	});

	it('base64url-encodes the device response bytes it gets back', async () => {
		const response = await presentMdoc({ responseUri: RESPONSE_URI });

		expect(JSON.parse(response.vpToken!)).toEqual({ q1: ['AQID'] });
	});

	it('uses the DC API call when given an origin instead of a response URI', async () => {
		await presentMdoc({ origin: 'https://verifier.example' });

		expect(wscdMock.generateDeviceResponseForDCAPI).toHaveBeenCalledTimes(1);
		expect(wscdMock.generateDeviceResponse).not.toHaveBeenCalled();
	});

	it('refuses both a response URI and an origin', async () => {
		await expect(
			presentMdoc({
				responseUri: RESPONSE_URI,
				origin: 'https://verifier.example',
			}),
		).rejects.toThrow(/only one should be provided/);
	});

	it('refuses neither a response URI nor an origin', async () => {
		await expect(presentMdoc({})).rejects.toThrow(
			/Missing responseUri or origin/,
		);
	});

	it('refuses a presentation with no disclosed claims', async () => {
		await expect(
			presentMdoc({ responseUri: RESPONSE_URI }, []),
		).rejects.toThrow(/disclosedClaims required/);
	});
});

describe('useOIDFlowSignHandler - zkp_req presentation', () => {
	const SEED = new Uint8Array(16).fill(7);
	const PRESENTATION = new Uint8Array([1, 2, 3, 4]);
	const DATA_TO_SIGN = new Uint8Array([9, 9]);
	const SIGNATURE = new Uint8Array(64).fill(5);

	const SYSTEM = 'nym_auth-longfellow-mdoc-1';

	/**
	 * The query half, as the selection hands it over. The channel's half - the
	 * handover and the system - is the handler's to settle.
	 */
	const zkpReq = {
		query: { id: 'nym', format: 'zkp_req' },
		clientMetadata: {
			vp_formats_supported: {
				zkp_req: {
					proof_backend_values: ['longfellow-libzk-v1'],
					system_id_values: [SYSTEM],
				},
			},
		},
	};

	/** A nym_auth attestation: a bare IssuerSigned whose MSO carries a device key. */
	async function nymAuthMdoc(): Promise<{ credential: string; kid: string }> {
		const { cborEncode, DataItem } = await import('@auth0/mdl/lib/cbor');
		const { base64url, calculateJwkThumbprint } = await import('jose');
		const x = new Uint8Array(32).fill(1);
		const y = new Uint8Array(32).fill(2);
		const coseKey = new Map<number, unknown>([
			[1, 2], // kty: EC2
			[-1, 1], // crv: P-256
			[-2, x],
			[-3, y],
		]);
		const mso = DataItem.fromData(
			new Map<string, unknown>([
				['docType', 'eu.europa.ec.eudi.nym_auth.1'],
				['deviceKeyInfo', new Map([['deviceKey', coseKey]])],
			]),
		);
		const issuerSigned = new Map<string, unknown>([
			['nameSpaces', new Map()],
			[
				'issuerAuth',
				[cborEncode(new Map([[1, -7]])), new Map(), cborEncode(mso), new Uint8Array(64)],
			],
		]);
		const kid = await calculateJwkThumbprint(
			{
				kty: 'EC',
				crv: 'P-256',
				x: base64url.encode(x),
				y: base64url.encode(y),
			},
			'sha256',
		);
		return { credential: base64url.encode(cborEncode(issuerSigned)), kid };
	}

	function fakeZkpService(overrides: Record<string, unknown> = {}) {
		return {
			systems: vi.fn(async () => [SYSTEM]),
			present: vi.fn(async (_request: unknown, sign: (d: Uint8Array) => Promise<Uint8Array>) => {
				await sign(DATA_TO_SIGN);
				return { presentation: PRESENTATION };
			}),
			...overrides,
		};
	}

	async function present(
		zkpService: unknown,
		entry: Record<string, unknown> = {},
	) {
		const { credential, kid } = await nymAuthMdoc();
		const { result } = renderSignHandlerWithKeystore({}, zkpService);
		const answer = result.current.signPresentation({
			...baseParams,
			credentialsToInclude: [
				{
					credentialId: 'z1',
					credentialQueryId: 'nym',
					credentialRaw: credential,
					zkpReq,
					zkpSeed: SEED,
					...entry,
				},
			],
		} as never);
		return { answer, credential, kid };
	}

	// The credential is an ordinary mdoc: only the request says it must be
	// proven rather than disclosed, so routing on the credential's format would
	// disclose it instead.
	it('routes a zkp_req query to the ZKP service, not the mdoc path', async () => {
		const zkp = fakeZkpService();

		const { answer, credential } = await present(zkp);
		await answer;

		expect(zkp.present).toHaveBeenCalledOnce();
		const request = zkp.present.mock.calls[0][0] as { handover?: unknown };
		expect(request).toMatchObject({
			...zkpReq,
			credential,
			seed: SEED,
			// Settled here, from the channel the sign request named.
			system: SYSTEM,
			verifierIdForm: 'semantic',
			verifierId: baseParams.audience,
		});
		expect(request.handover).toBeInstanceOf(Uint8Array);
		expect(wscdMock.generateDeviceResponse).not.toHaveBeenCalled();
	});

	it('signs the presenter statement with the attestation device key', async () => {
		wscdMock.signZkpStatement = vi.fn().mockResolvedValue(SIGNATURE);

		const { answer, kid } = await present(fakeZkpService());
		await answer;

		expect(wscdMock.signZkpStatement).toHaveBeenCalledWith({ kid, dataToSign: DATA_TO_SIGN });
	});

	it('carries the presentation into the vp_token, base64url', async () => {
		const { base64url } = await import('jose');

		const { answer } = await present(fakeZkpService());
		const response = await answer;

		expect(JSON.parse(response.vpToken!)).toEqual({
			nym: [base64url.encode(PRESENTATION)],
		});
	});

	// Nothing this wallet holds circuits for: vp_formats_not_supported, said
	// before the presenter is asked to do anything.
	it('refuses when the verifier accepts no system this wallet loaded', async () => {
		const zkp = fakeZkpService({ systems: vi.fn(async () => ['nym_auth-vega-mdoc-1']) });

		const { answer } = await present(zkp);

		await expect(answer).rejects.toThrow(/No system both the verifier and this wallet can use/);
	});

	it('refuses when the deployment serves no presenter', async () => {
		const { answer } = await present(null);

		await expect(answer).rejects.toThrow(/serves no zkp_req presenter/);
	});

	// The seed arrives with the credential at issuance. Its absence is this
	// wallet's problem, not the verifier's, and re-receiving is the remedy.
	it('refuses when the credential carries no delivered seed', async () => {
		const { answer } = await present(fakeZkpService(), { zkpSeed: undefined });

		await expect(answer).rejects.toThrow(/no delivered seed/);
	});

	it('keeps the code the presenter refused with', async () => {
		const zkp = fakeZkpService({
			present: vi.fn().mockRejectedValue({
				error_code: 'access_denied',
				kind: 'credential',
				code: 'seed_does_not_open_ssc',
			}),
		});

		const { answer } = await present(zkp);

		await expect(answer).rejects.toThrow(/access_denied \(seed_does_not_open_ssc\)/);
	});
});
