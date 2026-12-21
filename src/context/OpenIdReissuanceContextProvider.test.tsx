import React, { useContext } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import SessionContext from '@/context/SessionContext';
import CredentialsContext from '@/context/CredentialsContext';
import StatusContext from '@/context/StatusContext';
import { OpenIdReissuanceContext } from './OpenIdReissuanceContext';
import { OpenIdReissuanceContextProvider } from './OpenIdReissuanceContextProvider';

/**
 * Every instance records the calls made to it, in order, so the provider's
 * effects can be asserted on without a real reissuer.
 */
const instances: any[] = [];
const calls: string[] = [];
const reissueOptions: any[] = [];

vi.mock('@/lib/openid-reissuance', () => ({
	OpenIdReissuer: class {
		setCredentials = vi.fn(() => { calls.push('setCredentials'); });
		setCanRun = vi.fn((v: boolean) => { calls.push(`setCanRun:${v}`); });
		setOnline = vi.fn((v: unknown) => { calls.push(`setOnline:${v}`); });
		recheck = vi.fn(() => { calls.push('recheck'); });
		dispose = vi.fn(() => { calls.push('dispose'); });
		constructor(options: unknown) {
			reissueOptions.push(options);
			instances.push(this);
		}
	},
}));

const withLock = vi.fn(async (_name: string, task: (s: AbortSignal) => Promise<void>) =>
	task(new AbortController().signal));
vi.mock('@/lib/utils/lock', () => ({ withLock: (...a: any[]) => (withLock as any)(...a) }));

const refreshCredential = vi.fn();
const handleReceivedCredentials = vi.fn();
vi.mock('@/hooks/useOID4VCIFlow', () => ({
	OID4VCI_FLOW_LOCK: 'oid4vci-flow',
	useOID4VCIFlow: () => ({ refreshCredential, handleReceivedCredentials }),
}));

const parseOID4VCIRefreshEntry = vi.fn();
vi.mock('@/services/extensions/oid4vci-refresh', () => ({
	parseOID4VCIRefreshEntry: (...a: any[]) => parseOID4VCIRefreshEntry(...a),
}));

vi.mock('@/logger', () => ({ logger: { warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }));

const unblockUpdates = vi.fn();
const blockUpdates = vi.fn(() => unblockUpdates);

type Opts = {
	isLoggedIn?: boolean;
	isOnline?: boolean | null;
	isSafeToUpdate?: boolean;
	vcEntityList?: unknown;
	walletState?: unknown;
};

/** Surfaces whatever the provider puts on the context. */
const Probe = () => {
	const reissuer = useContext(OpenIdReissuanceContext);
	return <span data-testid="probe">{reissuer ? 'present' : 'absent'}</span>;
};

const tree = ({
	isLoggedIn = true,
	isOnline = true,
	isSafeToUpdate = true,
	vcEntityList = [{ batchId: 1 }] as unknown,
	walletState = { extensions: {} } as unknown,
}: Opts = {}) => (
	<StatusContext.Provider value={{ isOnline, isSafeToUpdate, blockUpdates } as any}>
		<SessionContext.Provider
			value={{
				isLoggedIn,
				keystore: { getCalculatedWalletState: () => walletState },
			} as any}
		>
			<CredentialsContext.Provider value={{ vcEntityList } as any}>
				<OpenIdReissuanceContextProvider>
					<Probe />
				</OpenIdReissuanceContextProvider>
			</CredentialsContext.Provider>
		</SessionContext.Provider>
	</StatusContext.Provider>
);

const renderProvider = (opts: Opts = {}) => render(tree(opts));

beforeEach(() => {
	vi.clearAllMocks();
	instances.length = 0;
	calls.length = 0;
	reissueOptions.length = 0;
});

describe('OpenIdReissuanceContextProvider', () => {
	describe('lifecycle', () => {
		it('provides no reissuer while logged out', () => {
			renderProvider({ isLoggedIn: false });

			expect(instances).toHaveLength(0);
			expect(screen.getByTestId('probe')).toHaveTextContent('absent');
		});

		it('creates a reissuer once logged in', () => {
			renderProvider();

			expect(instances).toHaveLength(1);
			expect(screen.getByTestId('probe')).toHaveTextContent('present');
		});

		it('disposes the reissuer on unmount', () => {
			renderProvider().unmount();

			expect(instances[0].dispose).toHaveBeenCalledTimes(1);
		});

		it('disposes the reissuer and clears the context on logout', () => {
			const { rerender } = renderProvider();

			rerender(tree({ isLoggedIn: false, vcEntityList: [] }));

			expect(instances[0].dispose).toHaveBeenCalledTimes(1);
			expect(screen.getByTestId('probe')).toHaveTextContent('absent');
		});

		it('does not rebuild the reissuer when unrelated state changes', () => {
			const { rerender } = renderProvider({ isSafeToUpdate: true });

			rerender(tree({ isSafeToUpdate: false }));

			expect(instances).toHaveLength(1);
		});
	});

	describe('state pushed into the reissuer', () => {
		it('passes the credential list', () => {
			const vcEntityList = [{ batchId: 7 }];
			renderProvider({ vcEntityList });

			expect(instances[0].setCredentials).toHaveBeenCalledWith(vcEntityList);
		});

		it('does not push a missing credential list', () => {
			// null, not undefined: a default parameter would fill undefined back in.
			renderProvider({ vcEntityList: null });

			expect(instances[0].setCredentials).not.toHaveBeenCalled();
		});

		it.each([true, false])('passes isSafeToUpdate=%s as canRun', (isSafeToUpdate) => {
			renderProvider({ isSafeToUpdate });

			expect(instances[0].setCanRun).toHaveBeenCalledWith(isSafeToUpdate);
		});

		it.each([true, false])('passes isOnline=%s', (isOnline) => {
			renderProvider({ isOnline });

			expect(instances[0].setOnline).toHaveBeenCalledWith(isOnline);
		});

		// Documents the ordering flagged in review: canRun arrives before the
		// real online state, and `null` is forwarded verbatim while the first
		// connectivity probe is still outstanding. Change this expectation
		// deliberately when that is fixed; see OpenIdReissuer's #online default.
		it('pushes credentials, then canRun, then online', () => {
			renderProvider({ isOnline: null });

			expect(calls).toEqual(['setCredentials', 'setCanRun:true', 'setOnline:null']);
		});
	});

	describe('visibility', () => {
		it('rechecks when the tab becomes visible again', () => {
			renderProvider();
			calls.length = 0;

			Object.defineProperty(document, 'visibilityState', {
				value: 'visible', configurable: true,
			});
			act(() => { document.dispatchEvent(new Event('visibilitychange')); });

			expect(instances[0].recheck).toHaveBeenCalledTimes(1);
		});

		it('does not recheck when the tab is hidden', () => {
			renderProvider();

			Object.defineProperty(document, 'visibilityState', {
				value: 'hidden', configurable: true,
			});
			act(() => { document.dispatchEvent(new Event('visibilitychange')); });

			expect(instances[0].recheck).not.toHaveBeenCalled();
		});

		it('stops listening after unmount', () => {
			const { unmount } = renderProvider();
			unmount();

			Object.defineProperty(document, 'visibilityState', {
				value: 'visible', configurable: true,
			});
			act(() => { document.dispatchEvent(new Event('visibilitychange')); });

			expect(instances[0].recheck).not.toHaveBeenCalled();
		});
	});

	describe('the callbacks handed to the reissuer', () => {
		it('reads a refresh entry for the batch out of wallet state', () => {
			const refreshEntries = { '5': 'stored-value' };
			renderProvider({
				walletState: { extensions: { 'org.siros.oid4vci.refresh': refreshEntries } },
			});

			reissueOptions[0].getRefreshEntry(5);

			expect(parseOID4VCIRefreshEntry).toHaveBeenCalledWith('stored-value');
		});

		it('survives wallet state with no extensions', () => {
			renderProvider({ walletState: null });

			reissueOptions[0].getRefreshEntry(5);

			expect(parseOID4VCIRefreshEntry).toHaveBeenCalledWith(undefined);
		});

		it('takes the flow lock when reissuing', async () => {
			renderProvider();

			await reissueOptions[0].withLock(vi.fn().mockResolvedValue(undefined));

			expect(withLock).toHaveBeenCalledWith('oid4vci-flow', expect.any(Function));
		});

		it('blocks updates for the duration of a reissue and releases afterwards', async () => {
			refreshCredential.mockResolvedValue({ success: true, credentials: ['c'] });
			handleReceivedCredentials.mockResolvedValue({ success: true });
			renderProvider();

			const ok = await reissueOptions[0].reissue(1, new AbortController().signal);

			expect(ok).toBe(true);
			expect(blockUpdates).toHaveBeenCalledWith('oid4vci-reissue');
			expect(unblockUpdates).toHaveBeenCalledTimes(1);
		});

		it('reports failure when the refresh fails, and still releases updates', async () => {
			refreshCredential.mockResolvedValue({ success: false });
			renderProvider();

			await expect(reissueOptions[0].reissue(1, new AbortController().signal))
				.resolves.toBe(false);
			expect(handleReceivedCredentials).not.toHaveBeenCalled();
			expect(unblockUpdates).toHaveBeenCalledTimes(1);
		});

		it('reports failure when the refresh returns no credentials', async () => {
			refreshCredential.mockResolvedValue({ success: true, credentials: [] });
			renderProvider();

			await expect(reissueOptions[0].reissue(1, new AbortController().signal))
				.resolves.toBe(false);
		});

		it('reports failure when storing the credentials fails', async () => {
			refreshCredential.mockResolvedValue({ success: true, credentials: ['c'] });
			handleReceivedCredentials.mockResolvedValue({ success: false });
			renderProvider();

			await expect(reissueOptions[0].reissue(1, new AbortController().signal))
				.resolves.toBe(false);
		});

		it('stops without storing when the signal is already aborted', async () => {
			refreshCredential.mockResolvedValue({ success: true, credentials: ['c'] });
			renderProvider();

			const controller = new AbortController();
			controller.abort();

			await expect(reissueOptions[0].reissue(1, controller.signal)).resolves.toBe(false);
			expect(handleReceivedCredentials).not.toHaveBeenCalled();
		});

		it('releases updates even when the refresh throws', async () => {
			refreshCredential.mockRejectedValue(new Error('network'));
			renderProvider();

			await expect(reissueOptions[0].reissue(1, new AbortController().signal))
				.rejects.toThrow('network');
			expect(unblockUpdates).toHaveBeenCalledTimes(1);
		});

		it('forwards the batch being replaced and the DPoP material when storing', async () => {
			refreshCredential.mockResolvedValue({
				success: true,
				credentials: ['c'],
				credentialIssuerIdentifier: 'https://issuer.example',
				selectedCredentialConfigurationId: 'pid',
				flowId: 'f1',
				dpopJwk: 'jwk',
				dpopKeyId: 'kid',
				refreshToken: 'rt',
			});
			handleReceivedCredentials.mockResolvedValue({ success: true });
			renderProvider();

			const signal = new AbortController().signal;
			await reissueOptions[0].reissue(9, signal);

			expect(handleReceivedCredentials).toHaveBeenCalledWith(
				['c'],
				'https://issuer.example',
				'pid',
				'f1',
				{ dpopJwk: 'jwk', dpopKeyId: 'kid', refreshToken: 'rt' },
				9,
				signal,
			);
		});
	});
});
