import type { ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { base64url } from 'jose';
import { cborEncode, DataItem } from '@auth0/mdl/lib/cbor';
import SessionContext from '@/context/SessionContext';
import CredentialsContext, { type ExtendedVcEntity } from '@/context/CredentialsContext';

import { useOID4VPFlow, type OID4VPErrorActions } from './useOID4VPFlow';
import type { OID4VPFlowResult } from '@/lib/openid-flow/types/OID4VPTypes';
import type { DCAPIRequest, DCAPISession } from '@/lib/openid-flow/platforms/dc-api';
import { OIDFlowError } from '@/lib/openid-flow/errors';
import type { DcqlQuery } from 'dcql';

const mocks = vi.hoisted(() => ({
	matchCredentials: vi.fn(),
	signPresentation: vi.fn(),
	reportNoMatchingCredentials: vi.fn(),
	releaseFlow: vi.fn(),
	transport: { transportType: 'websocket' as string },
	zkpService: () => null as unknown,
}));

// Only the entry point is stubbed: `shapeCredential` stays real, because the
// zkp_req match reads a credential's own type through it.
vi.mock('@/lib/services/CredentialMatchingService', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/lib/services/CredentialMatchingService')>()),
	matchCredentials: mocks.matchCredentials,
}));

vi.mock('@/context/OIDFlowTransportContext', () => ({
	useOIDFlowTransportSafe: () => ({
		transportType: mocks.transport.transportType,
		transport: { reportNoMatchingCredentials: mocks.reportNoMatchingCredentials, releaseFlow: mocks.releaseFlow },
		trustEvaluators: { evaluateVerifierTrust: async () => ({ trusted: true, name: 'Test Verifier' }) },
	}),
}));

vi.mock('@/context/SessionContext', async () => {
	const { createContext } = await vi.importActual<typeof import('react')>('react');
	return { default: createContext({ keystore: {}, api: {} }) };
});

vi.mock('@/context/CredentialsContext', async () => {
	const { createContext } = await vi.importActual<typeof import('react')>('react');
	return { default: createContext({ vcEntityList: [] }) };
});

vi.mock('./useOIDFlowSignHandler', () => ({
	useOIDFlowSignHandler: () => ({ signPresentation: mocks.signPresentation }),
}));

// A deployment with no presenter, which is what these cases are about: the
// zkp_req matching has its own suite.
vi.mock('./useZkpService', () => ({ useZkpService: () => mocks.zkpService() }));

const dcqlQuery = {
	credentials: [{ id: 'pid', format: 'dc+sd-jwt', meta: { vct_values: ['urn:eudi:pid:1'] } }],
} as unknown as DcqlQuery.Input;

const verifierInfo = { name: 'Test Verifier' };

const noMatch = {
	matches: [],
	code: 'NO_MATCHING_CREDENTIALS',
	no_match_reason: 'No credentials match DCQL query',
	missing_types: ['urn:eudi:pid:1'],
};

const engineNoMatch = {
	success: false,
	error: {
		code: 'NO_MATCHING_CREDENTIALS',
		message: 'You do not have a credential that matches this request',
		details: { redirect_uri: 'https://verifier.example.com/cb#error=access_denied' },
	},
};

function renderFlow() {
	const onError = vi.fn<(error: Error, actions?: OID4VPErrorActions) => void>();
	const { result, unmount } = renderHook(() => useOID4VPFlow({
		onError,
		onCredentialSelection: vi.fn().mockResolvedValue(new Map()),
	}));
	return { result, onError, unmount };
}

/**
 * Run a credential selection the way the presentation page does, with the
 * state updates the hook makes along the way wrapped in act().
 */
async function selectCredentials() {
	const { result, onError } = renderFlow();

	let flowResult: OID4VPFlowResult | undefined;
	await act(async () => {
		flowResult = await result.current.handleCredentialSelection(verifierInfo, dcqlQuery);
	});

	return { flowResult: flowResult!, onError, actions: onError.mock.calls[0]?.[1] };
}

describe('useOID4VPFlow / no matching credentials', () => {
	beforeEach(() => {
		mocks.transport.transportType = 'websocket';
		mocks.matchCredentials.mockReset();
		mocks.reportNoMatchingCredentials.mockReset();
		mocks.reportNoMatchingCredentials.mockResolvedValue(null);
	});

	it('fails with the local error and names the missing types, without contacting the engine', async () => {
		mocks.matchCredentials.mockReturnValue(noMatch);

		const { flowResult, onError } = await selectCredentials();

		expect(mocks.reportNoMatchingCredentials).not.toHaveBeenCalled();
		expect(flowResult).toEqual({
			success: false,
			error: {
				code: 'NO_MATCHING_CREDENTIALS',
				message: 'No credentials match DCQL query',
				details: { missing_types: ['urn:eudi:pid:1'] },
			},
		});
		expect(onError).toHaveBeenCalledWith(expect.any(OIDFlowError), expect.objectContaining({
			reportNoMatchingCredentials: expect.any(Function),
		}));
	});

	it('reports once when asked, and returns the verifier redirect from the engine', async () => {
		mocks.matchCredentials.mockReturnValue(noMatch);
		mocks.reportNoMatchingCredentials.mockResolvedValue(engineNoMatch);

		const { actions } = await selectCredentials();

		expect(await actions!.reportNoMatchingCredentials()).toBe('https://verifier.example.com/cb#error=access_denied');
		expect(await actions!.reportNoMatchingCredentials()).toBeUndefined();
		expect(mocks.reportNoMatchingCredentials).toHaveBeenCalledTimes(1);
	});

	it('ignores an engine answer with any other code', async () => {
		mocks.matchCredentials.mockReturnValue(noMatch);
		mocks.reportNoMatchingCredentials.mockResolvedValue({
			success: false,
			error: { code: 'UNKNOWN_FLOW', message: 'Flow not found', details: { redirect_uri: 'https://evil.example.com' } },
		});

		const { actions } = await selectCredentials();

		expect(await actions!.reportNoMatchingCredentials()).toBeUndefined();
	});

	it('returns no redirect when the engine does not answer', async () => {
		mocks.matchCredentials.mockReturnValue(noMatch);

		const { actions } = await selectCredentials();

		expect(await actions!.reportNoMatchingCredentials()).toBeUndefined();
		expect(mocks.reportNoMatchingCredentials).toHaveBeenCalledTimes(1);
	});

	it('does not report to an engine that is not orchestrating the flow', async () => {
		mocks.transport.transportType = 'http_proxy';
		mocks.matchCredentials.mockReturnValue(noMatch);

		const { actions } = await selectCredentials();

		expect(await actions!.reportNoMatchingCredentials()).toBeUndefined();
		expect(mocks.reportNoMatchingCredentials).not.toHaveBeenCalled();
	});

	it('does not report for errors other than a no-match', async () => {
		mocks.matchCredentials.mockImplementation(() => {
			throw new Error('wallet state unavailable');
		});

		const { flowResult, actions } = await selectCredentials();

		expect(flowResult.error?.code).toBe('SELECTION_ERROR');
		expect(await actions!.reportNoMatchingCredentials()).toBeUndefined();
		expect(mocks.reportNoMatchingCredentials).not.toHaveBeenCalled();
	});

	it('does not report a DC API no-match to the engine', async () => {
		mocks.matchCredentials.mockReturnValue(noMatch);
		const { result, onError } = renderFlow();

		let flowResult: OID4VPFlowResult | undefined;
		await act(async () => {
			flowResult = await result.current.handleDCAPIRequest(
				{ isSigned: false, dcqlQuery } as unknown as DCAPIRequest,
				[],
				'https://verifier.example.com',
			);
		});

		expect(flowResult!.error?.details).toEqual({ missing_types: ['urn:eudi:pid:1'] });
		expect(await onError.mock.calls[0][1]!.reportNoMatchingCredentials()).toBeUndefined();
		expect(mocks.reportNoMatchingCredentials).not.toHaveBeenCalled();
	});

	it('leaves the consent path alone when credentials do match', async () => {
		mocks.matchCredentials.mockReturnValue({
			matches: [{ input_descriptor_id: 'pid', credential_id: '1', format: 'dc+sd-jwt' }],
		});

		const { flowResult, onError } = await selectCredentials();

		expect(flowResult.success).toBe(true);
		expect(onError).not.toHaveBeenCalled();
		expect(mocks.reportNoMatchingCredentials).not.toHaveBeenCalled();
	});
});

describe('useOID4VPFlow / cancelling releases the flow', () => {
	beforeEach(() => {
		mocks.transport.transportType = 'websocket';
		mocks.matchCredentials.mockReset();
		mocks.releaseFlow.mockReset();
	});

	it('releases the flow when the user cancels the selection', async () => {
		mocks.matchCredentials.mockReturnValue({
			matches: [{ input_descriptor_id: 'pid', credential_id: '1', format: 'dc+sd-jwt' }],
		});
		const { result } = renderHook(() => useOID4VPFlow({
			onCredentialSelection: vi.fn().mockRejectedValue(new OIDFlowError({ code: 'USER_CANCELLED', message: 'User cancelled' })),
		}));

		let flowResult: OID4VPFlowResult | undefined;
		await act(async () => {
			flowResult = await result.current.handleCredentialSelection(verifierInfo, dcqlQuery);
		});

		expect(flowResult!.error?.code).toBe('USER_CANCELLED');
		expect(mocks.releaseFlow).toHaveBeenCalledTimes(1);
	});

	it('releases the flow on unmount', () => {
		const { unmount } = renderFlow();
		expect(mocks.releaseFlow).not.toHaveBeenCalled();

		unmount();

		expect(mocks.releaseFlow).toHaveBeenCalledTimes(1);
	});
});

describe('useOID4VPFlow / a zkp_req query', () => {
	const NYM_AUTH = 'eu.europa.ec.eudi.nym_auth.1';
	const SEED = new Uint8Array(16).fill(7);
	const BATCH_ID = 7;

	/** A bare IssuerSigned whose MSO names the doctype, which is what shaping reads. */
	function nymAuthMdoc(): string {
		const issuerSigned = new Map<string, unknown>([
			['nameSpaces', new Map([[NYM_AUTH, []]])],
			[
				'issuerAuth',
				[
					cborEncode(new Map([[1, -7]])),
					new Map(),
					cborEncode(DataItem.fromData(new Map([['docType', NYM_AUTH]]))),
					new Uint8Array(64),
				],
			],
		]);
		return base64url.encode(cborEncode(issuerSigned));
	}

	const credentialRaw = nymAuthMdoc();

	const zkpCredentialQuery = {
		id: 'nym',
		format: 'zkp_req',
		meta: { source_format: 'mso_mdoc', doctype_value: NYM_AUTH },
		_req: [{ fn_id: 'pseudonym', params: { config: 'known-offender-matching-ssc' }, return: 'nym' }],
	};
	const zkpDcqlQuery = { credentials: [zkpCredentialQuery] } as unknown as DcqlQuery.Input;
	const clientMetadata = {
		vp_formats_supported: {
			zkp_req: {
				proof_backend_values: ['longfellow-libzk-v1'],
				system_id_values: ['nym_auth-longfellow-mdoc-1'],
			},
		},
	};

	const verifiedRequest = {
		clientId: 'x509_san_dns:verifier.example',
		clientMetadata, signed: true, signatureVerification: 'verified' as const, responseMode: 'direct_post.jwt',
	};

	/** The record as stored: the delivered opening rides its metadata. */
	const storedCredential = {
		credentialId: 70,
		batchId: BATCH_ID,
		instanceId: 0,
		format: 'mso_mdoc',
		data: credentialRaw,
		kid: 'kid-nym',
		credentialIssuerIdentifier: 'https://issuer.example',
		credentialConfigurationId: 'nym_auth',
		metadata: [
			{
				type: 'hash_commitment',
				value: { alg: 'sha-256', path: [NYM_AUTH, 'ssc'], opening: base64url.encode(SEED) },
			},
		],
	};

	const vcEntityList = [
		{ ...storedCredential, instances: [{ instanceId: 0, sigCount: 0 }] },
	] as unknown as ExtendedVcEntity[];

	const keystore = {
		getCalculatedWalletState: vi.fn(() => ({ credentials: [storedCredential] })),
		addPresentations: vi.fn(async (_entries: { data: string }[]) => [[], {}, vi.fn()]),
	};

	function renderWithCredentials() {
		const onError = vi.fn<(error: Error, actions?: OID4VPErrorActions) => void>();
		const wrapper = ({ children }: { children: ReactNode }) => (
			<SessionContext.Provider value={{ keystore, api: { updatePrivateData: vi.fn() } } as never}>
				<CredentialsContext.Provider value={{ vcEntityList } as never}>
					{children}
				</CredentialsContext.Provider>
			</SessionContext.Provider>
		);
		const { result } = renderHook(
			() =>
				useOID4VPFlow({
					onError,
					onCredentialSelection: vi.fn().mockResolvedValue(new Map([['nym', BATCH_ID]])),
				}),
			{ wrapper },
		);
		return { result, onError };
	}

	async function select() {
		const { result, onError } = renderWithCredentials();
		let flowResult: OID4VPFlowResult | undefined;
		await act(async () => {
			flowResult = await result.current.handleCredentialSelection(
				verifierInfo,
				zkpDcqlQuery,
				undefined,
				verifiedRequest,
			);
		});
		return { flowResult: flowResult!, onError };
	}

	beforeEach(() => {
		mocks.transport.transportType = 'websocket';
		mocks.matchCredentials.mockReset();
		mocks.reportNoMatchingCredentials.mockReset().mockResolvedValue(null);
		mocks.zkpService = () => ({
			review: vi.fn(async () => ({ valid: { options: [[0]], req_sets: false } })),
			credentialUsable: vi.fn(async () => ({ usable: true, code: '' })),
		});
	});

	// The whole chain in one: the presenter reads the query, the wallet is
	// searched by type, the user's pick becomes a selection, and the selection
	// carries what the proof will need.
	it('matches, selects, and carries the query and the seed', async () => {
		const { flowResult } = await select();

		expect(flowResult.success).toBe(true);
		expect(flowResult.selectedCredentials).toEqual([
			{
				batchId: BATCH_ID,
				credentialQueryId: 'nym',
				walletCredentialRef: '70',
				credentialRaw,
				holderKeyKid: 'kid-nym',
				disclosedClaims: [],
				zkpReq: { query: zkpCredentialQuery, clientMetadata, clientId: verifiedRequest.clientId },
				zkpSeed: SEED,
			},
		]);
	});

	// The dcql library never sees the query: it cannot parse `_req`, and being
	// handed one fails over the whole request rather than that entry.
	it('does not hand the zkp_req query to the dcql matcher', async () => {
		await select();

		expect(mocks.matchCredentials).not.toHaveBeenCalled();
	});

	it('refuses by name when the deployment serves no presenter', async () => {
		mocks.zkpService = () => null;

		const { flowResult } = await select();

		expect(flowResult.success).toBe(false);
		expect(flowResult.error?.message).toContain('nym: no_presenter');
	});

	it('refuses by name when the presenter will not read the query', async () => {
		mocks.zkpService = () => ({
			review: vi.fn(async () => ({ error: 'item_member_unknown', item: 0 })),
			credentialUsable: vi.fn(async () => ({ usable: true, code: '' })),
		});

		const { flowResult } = await select();

		expect(flowResult.error?.message).toContain('nym: item_member_unknown');
	});

	// The symptom of a deployment serving a presenter older than this wallet:
	// the query is refused by name, not reported as a failure of the flow.
	it('refuses by name when the review cannot be made at all', async () => {
		mocks.zkpService = () => ({
			review: vi.fn(async () => {
				throw new Error('the presenter module serves no reviewZkpReqRequest');
			}),
			credentialUsable: vi.fn(async () => ({ usable: true, code: '' })),
		});

		const { flowResult } = await select();

		expect(flowResult.success).toBe(false);
		expect(flowResult.error?.message).toContain('nym: review_unavailable');
	});

	it('refuses before signing if the selected record no longer has an opening', async () => {
		keystore.getCalculatedWalletState.mockReturnValueOnce({ credentials: [{ ...storedCredential, metadata: [] }] });
		const { flowResult } = await select();
		expect(flowResult.error?.code).toBe('ZKP_REQ_REFUSED');
		expect(flowResult.selectedCredentials).toBeUndefined();
	});

	const origin = 'https://verifier.example';
	const request = {
		...verifiedRequest, clientMetadata: { ...clientMetadata, jwks: { keys: [{ use: 'enc' }] } },
		isSigned: true, signatureVerified: true, keyMaterial: { type: 'jwk', value: {} },
		dcqlQuery: zkpDcqlQuery, responseMode: 'dc_api.jwt', nonce: 'challenge', expectedOrigins: [origin],
	} as unknown as DCAPIRequest;

	it.each([
		{ signatureVerified: false }, { responseMode: 'dc_api' }, { expectedOrigins: ['https://other.example'] },
		{ clientMetadata }, { dcqlQuery: { credentials: [zkpCredentialQuery, zkpCredentialQuery] } },
		{ dcqlQuery: { credentials: [zkpCredentialQuery], credential_sets: [{ options: [['nym'], ['other']] }] } },
	])('refuses unverified, incomplete or ambiguous DC API proof requests %j', async change => {
		const { result } = renderWithCredentials();
		await act(async () => {
			const review = await result.current.handleDCAPIRequest({ ...request, ...change } as DCAPIRequest, [], origin);
			expect(review.error?.code).toBe('ZKP_REQ_REFUSED');
		});
	});

	it.each(['approved', 'changed origin', 'changed slot', 'removed credential', 'failed proof'])('binds DC API approval to the session and records only successful proof details (%s)', async scenario => {
		mocks.signPresentation.mockReset().mockResolvedValue({ vpToken: '{"nym":["proof"]}' });
		keystore.addPresentations.mockClear();
		const { result } = renderWithCredentials();
		const sendResponse = vi.fn();
		const session = {
			request, verifiedOrigin: scenario === 'changed origin' ? 'https://other.example' : origin,
			verifierJwkThumbprint: async () => 'thumbprint', sendResponse,
		} as unknown as DCAPISession;

		await act(async () => {
			const review = await result.current.handleDCAPIRequest(request, [String(BATCH_ID)], origin);
			expect(review.success).toBe(true);
			const picked = await result.current.handleCredentialSelection(
				review.verifierInfo!, review.dcqlQuery, review.conformantCredentials, review.verifiedRequest,
			);
			expect(picked.success).toBe(true);
			if (scenario === 'changed slot') picked.selectedCredentials![0].credentialQueryId = 'another';
			if (scenario === 'removed credential') keystore.getCalculatedWalletState.mockReturnValueOnce({ credentials: [] });
			if (scenario === 'failed proof') mocks.signPresentation.mockRejectedValueOnce(new Error('Proof failed'));
			const sent = await result.current.sendDCAPIResponse(session, picked.selectedCredentials!);
			expect(sent.success).toBe(scenario === 'approved');
			expect((await result.current.sendDCAPIResponse(session, picked.selectedCredentials!)).success).toBe(false);
		});
		if (scenario !== 'approved') {
			expect(sendResponse).not.toHaveBeenCalled();
			expect(keystore.addPresentations).not.toHaveBeenCalled();
			expect(mocks.signPresentation).toHaveBeenCalledTimes(scenario === 'failed proof' ? 1 : 0);
			return;
		}
		expect(mocks.signPresentation).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
			origin, nonce: request.nonce, verifierJwkThumbprint: 'thumbprint',
			credentialsToInclude: [expect.objectContaining({
				zkpReq: { query: zkpCredentialQuery, clientId: request.clientId, clientMetadata: request.clientMetadata },
				zkpSeed: SEED, disclosedClaims: [],
			})],
		}));
		expect(sendResponse).toHaveBeenCalledExactlyOnceWith({ nym: ['proof'] });
		const [[history]] = keystore.addPresentations.mock.calls;
		expect(JSON.parse(history[0].data)).toEqual({
			kind: 'zkp_req', proof: { recipient: request.clientId, assertions: [{ kind: 'pseudonym', config: 'known-offender-matching-ssc' }] },
		});
	});
});
