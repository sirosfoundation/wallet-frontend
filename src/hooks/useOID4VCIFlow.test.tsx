import type { ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import CredentialsContext, {
	type CredentialsContextValue,
} from '@/context/CredentialsContext';
import SessionContext, {
	type SessionContextValue,
} from '@/context/SessionContext';
import type { OID4VCIFlowResult } from '@/lib/openid-flow/types/OID4VCITypes';
import useOID4VCIFlow from './useOID4VCIFlow';

const { transport } = vi.hoisted(() => ({
	transport: {
		releaseFlow: vi.fn(),
		onProgress: vi.fn(),
		startOID4VCIFlow: vi.fn(),
		sendCredentialNotification: vi.fn(),
		isConnected: vi.fn().mockReturnValue(true),
	},
}));

vi.mock('@/context/OIDFlowTransportContext', () => ({
	useOIDFlowTransportSafe: () => ({ transport, transportType: 'websocket' }),
}));

vi.mock('@/config', async original => ({
	...await original<typeof import('@/config')>(), DISPLAY_ISSUANCE_WARNINGS: true,
}));

const verifyIssued = vi.hoisted(() => vi.fn());
vi.mock('@/lib/wallet-core/load', async original => ({
	...await original<typeof import('@/lib/wallet-core/load')>(),
	loadWalletCore: async () => ({ verifyIssued }),
}));
vi.mock('@/lib/wallet-core/network', () => ({
	walletNetwork: () => ({ pdp: { resolve: async ({ uri }) => ({ metadata: {
		credential_issuer: uri, credential_configurations_supported: {
			pid: { format: 'dc+sd-jwt', vct: 'urn:pid' },
			degree: { format: 'vc+sd-jwt', credential_definition: { type: ['Example'] } },
		},
	} }) } }),
}));

const parse = vi.fn();
const addCredentials = vi.fn();
const commit = vi.fn();
const updatePrivateData = vi.fn();
const account = vi.fn(() => 'alice');
const credentials = {
	credentialEngine: Promise.resolve({ credentialParsingEngine: { parse } }),
} as unknown as CredentialsContextValue;
const session = {
	keystore: { isOpen: () => true, getUserHandleB64u: account, addCredentials },
	api: { updatePrivateData },
	oidFlowClientAuthMaterialManager: {
		exportAuthMaterial: vi.fn().mockResolvedValue(undefined),
		seedMaterial: vi.fn(),
	},
} as unknown as SessionContextValue;
const wrapper = ({ children }: { children: ReactNode }) => (
	<SessionContext.Provider value={session}>
		<CredentialsContext.Provider value={credentials}>
			{children}
		</CredentialsContext.Provider>
	</SessionContext.Provider>
);

const OFFER_URL = new URL(
	'openid-credential-offer://?credential_offer_uri=https%3A%2F%2Fissuer.example.com%2Foffer',
);
const OFFER = {
	credential_issuer: 'https://issuer.example.com',
	credential_configuration_ids: ['pid'],
};
const AUTHORIZATION_RESULT: OID4VCIFlowResult = {
	success: true,
	authorizationUrl: 'https://as.example.com/authorize?request_uri=urn:x',
	codeVerifier: 'saved-verifier',
	issuerState: 'saved-state',
	authorizationContext: 'signed.authorization.context',
	credentialOffer: OFFER,
};
const CONTEXT_LIFETIME_MS = 5 * 60 * 1000;

describe('WebSocket credential receipt', () => {
	const batch = ['first', 'second'].map(credential => ({ credential, format: 'dc+sd-jwt', notificationId: 'n1' }));
	const issuer = { id: OFFER.credential_issuer };
	const pid = { format: 'dc+sd-jwt', vct: 'urn:pid' };
	const parsed = (credential = pid, warning = false) => ({
		success: true, value: {
			metadata: { credential, issuer },
			warnings: warning ? [{ code: 'NotFound' }] : [],
		},
	});

	beforeEach(() => {
		vi.clearAllMocks();
		parse.mockReset().mockResolvedValue(parsed());
		verifyIssued.mockReset().mockImplementation(async (_issuer, _config, copies) => copies.map(() => null));
		account.mockReturnValue('alice');
		addCredentials.mockResolvedValue([{}, 'encrypted', commit]);
	});

	function start(onIssuanceWarnings = vi.fn().mockResolvedValue(true)) {
		const { result } = renderHook(() => useOID4VCIFlow({ onIssuanceWarnings, review: async ({ configurations }) => configurations.map(c => c.id) }), { wrapper });
		return async (entries: OID4VCIFlowResult['credentials'] = batch) => {
			let outcome: OID4VCIFlowResult;
			await act(async () => {
				outcome = await result.current.handleReceivedCredentials({
					success: true, credentials: entries, credentialIssuerIdentifier: issuer.id,
					selectedCredentialConfigurationId: 'pid', flowId: 'flow',
				});
			});
			return outcome!;
		};
	}

	it.each([
		{ success: false, error: 'CouldNotParse' },
		parsed({ ...pid, vct: 'urn:other' }),
		{ success: true, value: { metadata: { credential: pid, issuer: { id: 'https://other.example' } } } },
	])('rejects a malformed or inconsistent second copy before any storage or notification', async second => {
		parse.mockResolvedValueOnce(parsed()).mockResolvedValueOnce(second);
		expect((await start()()).success).toBe(false);
		expect(parse).toHaveBeenCalledTimes(2);
		expect(addCredentials).not.toHaveBeenCalled();
		expect(transport.sendCredentialNotification).not.toHaveBeenCalled();
	});

	it('reviews warnings from later copies before storing the batch', async () => {
		parse.mockResolvedValueOnce(parsed()).mockResolvedValueOnce(parsed(pid, true));
		const review = vi.fn().mockResolvedValue(false);
		expect((await start(review)()).success).toBe(false);
		expect(review).toHaveBeenCalledExactlyOnceWith([{ code: 'NotFound' }]);
		expect(addCredentials).not.toHaveBeenCalled();
	});

	it('stops after account changes during review', async () => {
		parse.mockResolvedValue(parsed(pid, true));
		const review = vi.fn(async () => { account.mockReturnValue('bob'); return true; });
		expect((await start(review)()).success).toBe(false);
		expect(review).toHaveBeenCalledExactlyOnceWith([{ code: 'NotFound' }]);
		expect(addCredentials).not.toHaveBeenCalled();
	});

	it('withholds the entire receipt and notifications when core rejects a copy', async () => {
		verifyIssued.mockRejectedValueOnce(new Error('invalid issuer signature'));
		expect((await start()()).success).toBe(false);
		expect(verifyIssued).toHaveBeenCalledOnce();
		expect(addCredentials).not.toHaveBeenCalled();
		expect(transport.sendCredentialNotification).not.toHaveBeenCalled();
	});

	it('preserves the DIIP wire format, groups configurations and accepts once per response after commit', async () => {
		parse.mockResolvedValueOnce(parsed()).mockResolvedValueOnce(parsed()).mockResolvedValueOnce({
			success: true, value: { metadata: { credential: { format: 'vcdm2+sd-jwt', type: ['Example'] }, issuer } },
		});
		const receive = start();
		expect((await receive([...batch, {
			credential: 'diip', format: 'vc+sd-jwt', credentialConfigurationId: 'degree', notificationId: 'n2',
		}])).success).toBe(true);
		expect(addCredentials).toHaveBeenCalledOnce();
		const [[copies]] = addCredentials.mock.calls;
		expect(copies).toMatchObject([
			{ data: 'first', credentialConfigurationId: 'pid', instanceId: 0 },
			{ data: 'second', credentialConfigurationId: 'pid', instanceId: 1 },
			{ data: 'diip', format: 'vc+sd-jwt', credentialConfigurationId: 'degree', instanceId: 0 },
		]);
		expect(copies[1].batchId).toBe(copies[0].batchId);
		expect(copies[2].batchId).not.toBe(copies[0].batchId);
		expect(updatePrivateData).toHaveBeenCalledExactlyOnceWith('encrypted');
		expect(commit).toHaveBeenCalledOnce();
		expect(transport.sendCredentialNotification.mock.calls).toEqual([
			['flow', 'n1', 'credential_accepted'], ['flow', 'n2', 'credential_accepted'],
		]);
		expect(commit).toHaveBeenCalledBefore(transport.sendCredentialNotification);
	});
});

describe('useOID4VCIFlow: aborting a flow reaches the transport', () => {
	it('releases what the transport holds for the flow when the hook unmounts', () => {
		transport.releaseFlow.mockClear();
		const { unmount } = renderHook(() => useOID4VCIFlow(), { wrapper });
		expect(transport.releaseFlow).not.toHaveBeenCalled();

		unmount();

		expect(transport.releaseFlow).toHaveBeenCalledTimes(1);
	});

	it('does not release a second time when the aborted flow’s request then fails (it could hit a newer flow)', async () => {
		transport.releaseFlow.mockClear();
		let failStart!: (reason: Error) => void;
		transport.startOID4VCIFlow.mockImplementation(
			() =>
				new Promise((_resolve, reject) => {
					failStart = reject;
				}),
		);
		const { result, unmount } = renderHook(() => useOID4VCIFlow(), { wrapper });
		const outcome = result.current.handleCredentialOffer(
			new URL(
				'openid-credential-offer://?credential_offer_uri=https%3A%2F%2Fissuer.example.com%2Foffer',
			),
		);
		await vi.waitFor(() => expect(failStart).toBeTypeOf('function'));

		unmount();
		expect(transport.releaseFlow).toHaveBeenCalledTimes(1);
		failStart(new Error('The flow was released locally'));
		const settled = await outcome;

		expect(settled.error?.code).toBe('ABORTED');
		expect(transport.releaseFlow).toHaveBeenCalledTimes(1);
	});

	it('forwards a pre-authorized code once and unsubscribes on failure', async () => {
		const unsubscribe = vi.fn();
		transport.onProgress.mockReturnValueOnce(unsubscribe);
		transport.startOID4VCIFlow.mockReset().mockRejectedValueOnce(new Error('declined'));
		const { result } = renderHook(() => useOID4VCIFlow({ onProgress: vi.fn() }), { wrapper });
		const outcome = await result.current.requestWithPreAuthorization('grant', '1234');
		expect(transport.startOID4VCIFlow).toHaveBeenCalledExactlyOnceWith({ preAuthorizedCode: 'grant', txCodeInput: '1234' });
		expect(outcome.error?.code).toBe('PREAUTH_ERROR');
		expect(unsubscribe).toHaveBeenCalledOnce();
	});

	it('releases it when starting the flow fails locally', async () => {
		transport.releaseFlow.mockClear();
		transport.startOID4VCIFlow.mockRejectedValue(new Error('boom'));
		const { result } = renderHook(() => useOID4VCIFlow(), { wrapper });

		const outcome = await result.current.handleCredentialOffer(
			new URL(
				'openid-credential-offer://?credential_offer_uri=https%3A%2F%2Fissuer.example.com%2Foffer',
			),
		);

		expect(outcome.success).toBe(false);
		expect(transport.releaseFlow).toHaveBeenCalled();
	});
});

describe('useOID4VCIFlow: resuming after a same-tab redirect', () => {
	beforeEach(() => {
		sessionStorage.clear();
		transport.startOID4VCIFlow.mockReset();
	});

	afterEach(() => {
		account.mockReturnValue('alice');
		vi.useRealTimers();
	});

	it('sends the saved context and verifier with the callback state and iss after a remount', async () => {
		await saveAuthorizationResult(AUTHORIZATION_RESULT);
		transport.startOID4VCIFlow.mockResolvedValueOnce({ success: true });
		const { result } = renderHook(() => useOID4VCIFlow(), { wrapper });

		const outcome = await result.current.handleAuthorizationResponse(
			'auth-code',
			'saved-state',
			'https://as.example.com',
		);

		expect(outcome.success).toBe(true);
		expect(transport.startOID4VCIFlow).toHaveBeenLastCalledWith(
			expect.objectContaining({
				credentialOffer: JSON.stringify(OFFER),
				authorizationCode: 'auth-code',
				codeVerifier: 'saved-verifier',
				state: 'saved-state',
				authorizationResponseIssuer: 'https://as.example.com',
				authorizationContext: 'signed.authorization.context',
			}),
		);
	});

	it('saves and sends the context when the authorization result has no verifier', async () => {
		await saveAuthorizationResult({
			...AUTHORIZATION_RESULT,
			codeVerifier: undefined,
		});
		transport.startOID4VCIFlow.mockResolvedValueOnce({ success: true });
		const { result } = renderHook(() => useOID4VCIFlow(), { wrapper });

		const outcome = await result.current.handleAuthorizationResponse(
			'auth-code',
			'saved-state',
			undefined,
		);

		expect(outcome.success).toBe(true);
		const [params] = transport.startOID4VCIFlow.mock.lastCall!;
		expect(params.authorizationContext).toBe('signed.authorization.context');
		expect(params.state).toBe('saved-state');
		expect(params.codeVerifier).toBeUndefined();
		expect(params.authorizationResponseIssuer).toBeUndefined();
	});

	it('discards the pending authorization before sending a code from a different wallet', async () => {
		await saveAuthorizationResult(AUTHORIZATION_RESULT);
		account.mockReturnValue('bob');
		const { result } = renderHook(() => useOID4VCIFlow(), { wrapper });
		const outcome = await result.current.handleAuthorizationResponse('auth-code', 'saved-state');
		expect(outcome.success).toBe(false);
		expect(transport.startOID4VCIFlow).toHaveBeenCalledTimes(1);
		expect(sessionStorage.length).toBe(0);
	});

	it('still resumes at exactly five minutes', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		await saveAuthorizationResult(AUTHORIZATION_RESULT);
		vi.setSystemTime(Date.now() + CONTEXT_LIFETIME_MS);
		transport.startOID4VCIFlow.mockResolvedValueOnce({ success: true });
		const { result } = renderHook(() => useOID4VCIFlow(), { wrapper });

		const outcome = await result.current.handleAuthorizationResponse(
			'auth-code',
			'saved-state',
			'https://as.example.com',
		);

		expect(outcome.success).toBe(true);
		expect(transport.startOID4VCIFlow).toHaveBeenCalledTimes(2);
	});

	it('drops the saved flow once five minutes have passed and never resumes it', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		await saveAuthorizationResult(AUTHORIZATION_RESULT);
		vi.setSystemTime(Date.now() + CONTEXT_LIFETIME_MS + 1);
		const { result } = renderHook(() => useOID4VCIFlow(), { wrapper });

		const outcome = await result.current.handleAuthorizationResponse(
			'auth-code',
			'saved-state',
			'https://as.example.com',
		);

		expect(outcome.success).toBe(false);
		expect(transport.startOID4VCIFlow).toHaveBeenCalledTimes(1);
		expect(sessionStorage.length).toBe(0);
	});
});

/**
 * Runs a credential offer that ends in an authorization redirect, then unmounts the hook like the page leaving.
 */
async function saveAuthorizationResult(
	authorizationResult: OID4VCIFlowResult,
): Promise<void> {
	transport.startOID4VCIFlow.mockResolvedValueOnce(authorizationResult);
	const { result, unmount } = renderHook(() => useOID4VCIFlow(), { wrapper });

	const outcome = await result.current.handleCredentialOffer(OFFER_URL);

	expect(outcome.authorizationUrl).toBe(authorizationResult.authorizationUrl);
	unmount();
}
