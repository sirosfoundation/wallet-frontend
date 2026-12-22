import React, { useContext } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, waitFor, act } from '@testing-library/react';
import { CredentialVerificationError } from 'wallet-common';
import { TokenStatus } from '@sirosfoundation/token-status-list';
import SessionContext from './SessionContext';
import CredentialsContext from './CredentialsContext';
import { WalletStateExtension } from '@/services/WalletStateSchema';
import { serializeOID4VCIRefreshEntry } from '@/services/extensions/oid4vci-refresh';
import { CredentialsContextProvider } from './CredentialsContextProvider';

// --- the credential engine and its neighbours -------------------------------

const verify = vi.fn();
const parse = vi.fn();
vi.mock('../lib/initializeCredentialEngine', () => ({
	initializeCredentialEngine: vi.fn(async () => ({
		credentialVerifyingEngine: { verify: (...a: unknown[]) => verify(...a) },
		credentialParsingEngine: { parse: (...a: unknown[]) => parse(...a) },
	})),
}));

vi.mock('@sirosfoundation/authzen-client', () => ({
	AuthZENClient: class { evaluate = vi.fn(); },
}));

// Stable across renders: new objects would re-create the engine on every render.
const { helper, httpClient } = vi.hoisted(() => ({
	helper: { getCredentialIssuerMetadata: () => undefined },
	httpClient: { get: () => undefined },
}));

vi.mock('@/lib/services/OpenID4VCIHelper', () => ({
	useOpenID4VCIHelper: () => helper,
}));

vi.mock('@/hooks/useHttpClient', () => ({ useHttpClient: () => httpClient }));

vi.mock('@/config', () => ({ BACKEND_URL: 'https://backend.example' }));

vi.mock('@/lib/tenant', () => ({ getTenantFromUrlPath: () => 'default' }));

vi.mock('@/logger', () => ({
	logger: { warn: vi.fn(), error: vi.fn(), debug: vi.fn(), info: vi.fn() },
}));

// --- the status-list store --------------------------------------------------

const setTokens = vi.fn();
const statuses = { current: new Map<number, unknown>() };
let notifyStatuses: (() => void) | undefined;

vi.mock('@/hooks/useTokenStatusLists', () => ({
	useTokenStatusLists: () => ({
		setTokens: (...a: unknown[]) => setTokens(...a),
		subscribe: (onChange: () => void) => {
			notifyStatuses = onChange;
			return () => { notifyStatuses = undefined; };
		},
		getStatuses: () => statuses.current,
	}),
}));

const getTokenStatusListEntity = vi.fn();
vi.mock('@/lib/verifiable-credentials', async (importOriginal) => ({
	...(await importOriginal<object>()),
	getTokenStatusListEntity: (...a: unknown[]) => getTokenStatusListEntity(...a),
}));

let provided: React.ContextType<typeof CredentialsContext>;

beforeEach(() => {
	vi.clearAllMocks();
	statuses.current = new Map();
	notifyStatuses = undefined;
	verify.mockResolvedValue({ success: true });
	parse.mockResolvedValue({
		success: true,
		value: { validityInfo: { signed: new Date('2026-01-01T00:00:00Z') } },
	});
	getTokenStatusListEntity.mockReturnValue(undefined);
});

describe('CredentialsContextProvider', () => {
	it('keeps only the first instance of each batch', async () => {
		await renderAndSettle({
			walletState: walletState({
				credentials: [
					credential({ instanceId: 0, credentialId: 100 }),
					credential({ instanceId: 1, credentialId: 101 }),
				],
			}),
		});

		expect(provided?.vcEntityList).toHaveLength(1);
		expect(provided?.vcEntityList?.[0].instances).toHaveLength(2);
	});

	it('publishes the new per-copy usage even when batch totals stay unchanged', async () => {
		const credentials = [credential(), credential({ instanceId: 1, credentialId: 101 })];
		const updated = (id: number) => walletState({
			credentials, presentations: [{ usedCredentialIds: [id], presentationTimestampSeconds: 1800000000 }],
		});
		const view = await renderAndSettle({ walletState: updated(100) });
		const counts = () => provided?.vcEntityList?.[0].instances.map(copy => copy.sigCount);
		expect(counts()).toEqual([1, 0]);
		view.rerender(tree({ walletState: updated(101) }));
		await waitFor(() => expect(counts()).toEqual([0, 1]));
	});

	it('drops credentials it cannot parse', async () => {
		parse.mockResolvedValue({ success: false });
		render(tree());

		await waitFor(() => expect(provided?.vcEntityList).toEqual([]));
	});

	it('marks an expired credential', async () => {
		verify.mockResolvedValue({
			success: false, error: CredentialVerificationError.ExpiredCredential,
		});
		await renderAndSettle();

		expect(provided?.vcEntityList?.[0].isExpired).toBe(true);
	});

	it('does not mark a credential expired for an unrelated failure', async () => {
		verify.mockResolvedValue({ success: false, error: 'SomethingElse' });
		await renderAndSettle();

		expect(provided?.vcEntityList?.[0].isExpired).toBe(false);
	});

	describe('usage counting', () => {
		it('counts presentations made after issuance', async () => {
			await renderAndSettle({
				walletState: walletState({
					presentations: [
						{ usedCredentialIds: [100], presentationTimestampSeconds: 1800000000 },
					],
				}),
			});

			expect(provided?.vcEntityList?.[0].sigCount).toBe(1);
		});

		it('ignores history carried over from an older batch', async () => {
			await renderAndSettle({
				walletState: walletState({
					// Before the 2026-01-01 signing date, so not this batch's usage.
					presentations: [
						{ usedCredentialIds: [100], presentationTimestampSeconds: 1 },
					],
				}),
			});

			expect(provided?.vcEntityList?.[0].sigCount).toBe(0);
		});

		it('counts all usage when the credential has no signing date', async () => {
			parse.mockResolvedValue({ success: true, value: { validityInfo: {} } });
			await renderAndSettle({
				walletState: walletState({
					presentations: [
						{ usedCredentialIds: [100], presentationTimestampSeconds: 5 },
					],
				}),
			});

			expect(provided?.vcEntityList?.[0].sigCount).toBe(1);
		});

		it('reports a batch as exhausted once every instance is used', async () => {
			await renderAndSettle({
				walletState: walletState({
					credentials: [
						credential({ instanceId: 0, credentialId: 100 }),
						credential({ instanceId: 1, credentialId: 101 }),
					],
					presentations: [
						{ usedCredentialIds: [100], presentationTimestampSeconds: 1800000000 },
						{ usedCredentialIds: [101], presentationTimestampSeconds: 1800000000 },
					],
				}),
			});

			expect(provided?.vcEntityList?.[0].isBatchExhausted).toBe(true);
		});

		it('never reports a single-instance batch as exhausted', async () => {
			await renderAndSettle({
				walletState: walletState({
					presentations: [
						{ usedCredentialIds: [100], presentationTimestampSeconds: 1800000000 },
					],
				}),
			});

			expect(provided?.vcEntityList?.[0].isBatchExhausted).toBe(false);
		});

		it('counts the unused instances as usable', async () => {
			await renderAndSettle({
				walletState: walletState({
					credentials: [
						credential({ instanceId: 0, credentialId: 100 }),
						credential({ instanceId: 1, credentialId: 101 }),
					],
					presentations: [
						{ usedCredentialIds: [100], presentationTimestampSeconds: 1800000000 },
					],
				}),
			});

			expect(provided?.vcEntityList?.[0].usableInstanceCount).toBe(1);
		});
	});

	describe('reuse policy', () => {
		it('forbids reuse when the batch refresh entry allows each instance once', async () => {
			await renderAndSettle({
				walletState: walletState({
					extensions: { [WalletStateExtension.OID4VCI_REFRESH]: { '1': onceOnlyRefreshEntry() } },
				}),
			});

			expect(provided?.vcEntityList?.[0].isReuseForbidden).toBe(true);
		});

		it('allows reuse when only another batch has a once-only refresh entry', async () => {
			await renderAndSettle({
				walletState: walletState({
					extensions: { [WalletStateExtension.OID4VCI_REFRESH]: { '2': onceOnlyRefreshEntry() } },
				}),
			});

			expect(provided?.vcEntityList?.[0].isReuseForbidden).toBe(false);
		});
	});

	describe('status lists', () => {
		it('registers no tokens when no instance carries a status list', async () => {
			await renderAndSettle();

			await waitFor(() => expect(setTokens).toHaveBeenCalled());
			expect(setTokens.mock.calls.at(-1)![0].size).toBe(0);
		});

		it('registers the status-list entry of each instance', async () => {
			getTokenStatusListEntity.mockReturnValue({ uri: 'https://lists.example', idx: 3 });
			await renderAndSettle();

			await waitFor(() => expect(setTokens.mock.calls.at(-1)![0].size).toBe(1));
			expect([...setTokens.mock.calls.at(-1)![0].keys()]).toEqual([100]);
		});

		it('recounts usable instances when statuses arrive', async () => {
			getTokenStatusListEntity.mockReturnValue({ uri: 'https://lists.example', idx: 3 });
			await renderAndSettle();
			expect(provided?.vcEntityList?.[0].usableInstanceCount).toBe(1);

			statuses.current = new Map([[100, TokenStatus.INVALID]]);
			act(() => { notifyStatuses?.(); });

			expect(provided?.vcEntityList?.[0].usableInstanceCount).toBe(0);
		});
	});

	it('exposes the issuance sessions still awaiting a transaction', async () => {
		await renderAndSettle({
			walletState: walletState({
				credentialIssuanceSessions: [
					{ credentialEndpoint: { transactionId: 'tx-1' } },
					{ credentialEndpoint: {} },
				],
			}),
		});

		await waitFor(() => expect(provided?.pendingTransactions).toHaveLength(1));
	});

	it('provides no list when wallet state has no credentials', async () => {
		const readCredentials = vi.fn(() => undefined);
		render(tree({
			walletState: {
				get credentials() { return readCredentials(); },
				presentations: [],
				credentialIssuanceSessions: [],
			},
		}));

		// Only the load reads credentials, and only once the engine is ready.
		await waitFor(() => expect(readCredentials).toHaveBeenCalled());
		await act(async () => {});

		expect(provided?.vcEntityList).toBeNull();
		expect(setTokens).not.toHaveBeenCalled();
	});

	it('provides no list when wallet state has no presentations', async () => {
		const readPresentations = vi.fn(() => undefined);
		render(tree({
			walletState: {
				credentials: [credential()],
				get presentations() { return readPresentations(); },
				credentialIssuanceSessions: [],
			},
		}));

		await waitFor(() => expect(readPresentations).toHaveBeenCalled());
		await act(async () => {});

		expect(provided?.vcEntityList).toBeNull();
	});

	it('newest batch first', async () => {
		await renderAndSettle({
			walletState: walletState({
				credentials: [
					credential({ batchId: 1, credentialId: 100 }),
					credential({ batchId: 2, credentialId: 200 }),
				],
			}),
		});

		expect(provided?.vcEntityList?.map((v) => v.batchId)).toEqual([2, 1]);
	});
});

type Opts = { isLoggedIn?: boolean; walletState?: unknown };

function credential(over: Record<string, unknown> = {}) {
	return {
		batchId: 1,
		instanceId: 0,
		credentialId: 100,
		format: 'mso_mdoc',
		data: 'raw',
		...over,
	};
}

function walletState(over: Record<string, unknown> = {}) {
	return {
		credentials: [credential()],
		presentations: [],
		credentialIssuanceSessions: [],
		extensions: {},
		...over,
	};
}

function onceOnlyRefreshEntry(): string {
	return serializeOID4VCIRefreshEntry({
		refreshToken: 'rt',
		credentialIssuerIdentifier: 'https://issuer.example',
		credentialConfigurationId: 'pid',
		reusePolicy: { options: [{ details: ['once_only'] }] },
	});
}

function Probe() {
	provided = useContext(CredentialsContext);
	return null;
}

function tree({ isLoggedIn = true, walletState: S = walletState() }: Opts = {}) {
	return (
		<SessionContext.Provider
			value={{
				isLoggedIn,
				keystore: { getCalculatedWalletState: () => S },
				api: { getExternalEntity: vi.fn().mockResolvedValue({ data: [] }) },
				authTokens: {
					ensureAnonymousToken: vi.fn().mockResolvedValue({ raw: 'anon' }),
					ensureBackendToken: vi.fn().mockResolvedValue({ raw: 'backend' }),
				},
			} as any}
		>
			<CredentialsContextProvider><Probe /></CredentialsContextProvider>
		</SessionContext.Provider>
	);
}

/**
 * Renders and waits for the first credential list to settle.
 */
async function renderAndSettle(opts: Opts = {}) {
	const result = render(tree(opts));
	await waitFor(() => expect(provided?.vcEntityList).not.toBeNull());
	return result;
}
