import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { render, waitFor } from '@testing-library/react';
import useOID4VCIFlow from '@/hooks/useOID4VCIFlow';
import OpenIDFlowCallback from './OpenIDFlowCallback';

const { log, flow, transport } = vi.hoisted(() => ({
	transport: { wallet: { present: vi.fn() } },
	log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
	flow: {
		closeIssuance: vi.fn(),
		handleCredentialOffer: vi.fn(),
		requestWithPreAuthorization: vi.fn(),
		handleAuthorizationResponse: vi.fn(),
		handleReceivedCredentials: vi.fn(),
	},
}));

vi.mock('@/logger', () => ({ logger: log, jsonToLog: (value: unknown) => JSON.stringify(value) }));
vi.mock('@/context/TenantContext', () => ({ useTenant: () => ({ buildPath: () => '/' }) }));
vi.mock('react-router', () => ({ Navigate: () => null, useNavigate: () => vi.fn(), useLocation: () => ({ state: null }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/hooks/useErrorDialog', () => ({ default: () => ({ displayError: vi.fn() }) }));
vi.mock('@/hooks/useOID4VCIFlow', () => ({ default: vi.fn(() => flow), OID4VCI_FLOW_LOCK: 'oid4vci-flow' }));
vi.mock('@/lib/utils/lock', () => ({ withLockOrSteal: (_name: string, task: () => Promise<unknown>) => task() }));
vi.mock('@/hooks/useWalletCore', () => ({ useWalletCore: () => transport.wallet }));
vi.mock('@/context/TxCodeInputContext', () => ({
	useTxCodeInput: () => ({ requestTxCode: vi.fn(), state: { isOpen: false }, handleSubmit: vi.fn(), handleCancel: vi.fn() }),
}));
vi.mock('@/components/Popups/TxCodeInputPopup', () => ({ TxCodeInputPopup: () => null }));
vi.mock('@/components/Popups/IssuanceWarningPopup', () => ({ default: () => null }));
vi.mock('@/components/Shared/Spinner', () => ({ default: () => null }));
vi.mock('@/hooks/useStatusContext', () => ({ useStatusContext: () => ({ blockUpdates: () => () => undefined }) }));
vi.mock('@/components/flows/PresentCredentialsFlow', () => ({
	PresentCredentialsFlow: ({ view }: { view: { status: string } }) => <p>{view.status}</p>,
}));

const SEED = 'ef'.repeat(16);
const CREDENTIAL = 'eyJhbGciOiJFUzI1NiJ9.issued.credential~disclosure~';

it('opens a link once without the issuance socket and cancels it on account change', async () => {
	window.history.pushState({}, '', '/cb?client_id=client&request_uri=https%3A%2F%2Fexample.org%2Frequest');
	const link = window.location.href;
	const { present } = transport.wallet;
	present.mockImplementation((_, host) => host.review({ verifier: { id: 'example.org' } }));
	const page = render(<OpenIDFlowCallback />, { reactStrictMode: true });
	await page.findByText('request');
	expect(useOID4VCIFlow).not.toHaveBeenCalled();
	expect(present).toHaveBeenCalledExactlyOnceWith(link, expect.anything());
	expect(window.location.search).toBe('');

	transport.wallet = { present: vi.fn() };
	page.rerender(<OpenIDFlowCallback />);
	expect(present.mock.calls[0][1].signal.aborted).toBe(true);
	expect(transport.wallet.present).not.toHaveBeenCalled();
	expect(page.queryByText('request')).toBeNull();
});

describe('OpenIDFlowCallback: logging a completed offer', () => {
	beforeEach(() => {
		Object.values(log).forEach((fn) => fn.mockClear());
		window.history.pushState({}, '', '/cb?credential_offer_uri=https%3A%2F%2Fissuer.example.com%2Foffer');
	});

	it('never logs the flow result: a decrypted seed and the credentials stay out of every log call', async () => {
		flow.handleCredentialOffer.mockResolvedValue({
			success: true,
			credentials: [{ format: 'dc+sd-jwt', credential: CREDENTIAL }],
			credentialMetadata: { 'org.siros.secret_seed': { ns: SEED }, display: [{ name: 'PID' }] },
			credentialIssuerIdentifier: 'https://issuer.example.com',
		});
		flow.handleReceivedCredentials.mockResolvedValue({ success: true });

		render(<OpenIDFlowCallback />);

		await waitFor(() => expect(flow.handleReceivedCredentials).toHaveBeenCalled());
		const everything = JSON.stringify(Object.values(log).flatMap((fn) => fn.mock.calls));
		expect(everything).not.toContain(SEED);
		expect(everything).not.toContain(CREDENTIAL);
		expect(everything).not.toContain('org.siros.secret_seed');
	});

	it('logs only non-sensitive status fields of the offer result', async () => {
		flow.handleCredentialOffer.mockResolvedValue({
			success: true,
			credentials: [{ format: 'dc+sd-jwt', credential: CREDENTIAL }],
			credentialMetadata: { 'org.siros.secret_seed': { ns: SEED } },
			preAuthorizedCode: 'pre-auth-code-secret',
		});
		flow.handleReceivedCredentials.mockResolvedValue({ success: true });
		flow.requestWithPreAuthorization.mockResolvedValue({ success: false });

		render(<OpenIDFlowCallback />);

		await waitFor(() => expect(log.debug).toHaveBeenCalledWith('Received credential offer:', expect.anything()));
		const [, logged] = log.debug.mock.calls.find(([message]) => message === 'Received credential offer:')!;
		expect(logged).toEqual({
			success: true,
			credentialCount: 1,
			authorizationRequired: false,
			preAuthorized: true,
			txCodeRequired: false,
			errorCode: undefined,
		});
		expect(JSON.stringify(log.debug.mock.calls)).not.toContain('pre-auth-code-secret');
	});
});

describe('OpenIDFlowCallback: authorization response iss', () => {
	beforeEach(() => {
		flow.handleAuthorizationResponse.mockReset();
		flow.handleAuthorizationResponse.mockResolvedValue({ success: true });
	});

	it('forwards a single iss exactly as received', async () => {
		window.history.pushState({}, '', '/cb?code=abc&state=xyz&iss=https%3A%2F%2Fas.example.com%2F');

		render(<OpenIDFlowCallback />);

		await waitFor(() => expect(flow.handleAuthorizationResponse).toHaveBeenCalledWith('abc', 'xyz', 'https://as.example.com/'));
	});

	it('forwards no iss when the callback has none', async () => {
		window.history.pushState({}, '', '/cb?code=abc&state=xyz');

		render(<OpenIDFlowCallback />);

		await waitFor(() => expect(flow.handleAuthorizationResponse).toHaveBeenCalledWith('abc', 'xyz', undefined));
	});

	it('rejects duplicate iss parameters, even identical ones', async () => {
		window.history.pushState({}, '', '/cb?code=abc&state=xyz&iss=https%3A%2F%2Fas.example.com&iss=https%3A%2F%2Fas.example.com');

		render(<OpenIDFlowCallback />);

		await waitFor(() => expect(log.error).toHaveBeenCalledWith('Error in OID4VCI flow:', expect.anything()));
		expect(flow.handleAuthorizationResponse).not.toHaveBeenCalled();
	});
});

describe('OpenIDFlowCallback: no whole result or response is ever handed to the logger', () => {
	it('passes no flow result variable to a logger call', () => {
		const source = readFileSync(resolve(process.cwd(), 'src/pages/OpenIDFlowCallback/OpenIDFlowCallback.tsx'), 'utf8');

		for (const variable of ['offer', 'sendResult', 'preAuthResult', 'result']) {
			expect(source).not.toMatch(new RegExp(`logger\\.\\w+\\([^)]*,\\s*${variable}\\s*\\)`));
		}
	});
});
