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

const parse = vi.fn();
const addCredentials = vi.fn();
const commit = vi.fn();
const updatePrivateData = vi.fn();
const credentials = {
	credentialEngine: Promise.resolve({ credentialParsingEngine: { parse } }),
} as unknown as CredentialsContextValue;
const session = {
	keystore: { addCredentials },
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

	beforeEach(() => {
		vi.clearAllMocks();
		parse.mockResolvedValue({ success: true, value: {} });
		addCredentials.mockResolvedValue([{}, 'encrypted', commit]);
	});

	async function receive(entries: OID4VCIFlowResult['credentials']) {
		const { result } = renderHook(() => useOID4VCIFlow(), { wrapper });
		await act(async () => {
			await result.current.handleReceivedCredentials(entries, OFFER.credential_issuer, 'pid', 'flow');
		});
		return result.current.error;
	}

	it('withholds notifications when the wallet cannot persist the batch', async () => {
		updatePrivateData.mockRejectedValueOnce(new Error('save failed'));
		expect(await receive(batch)).toMatchObject({ message: 'save failed' });
		expect(commit).not.toHaveBeenCalled();
		expect(transport.sendCredentialNotification).not.toHaveBeenCalled();
	});

	it('preserves the DIIP wire format, groups configurations and accepts once per response after commit', async () => {
		expect(await receive([...batch, {
			credential: 'diip', format: 'vc+sd-jwt', credentialConfigurationId: 'degree', notificationId: 'n2',
		}])).toBeNull();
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
