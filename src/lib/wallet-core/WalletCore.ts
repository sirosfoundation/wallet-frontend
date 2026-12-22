// Copyright 2026 SIROS Foundation. BSD 2-Clause License.
import type { OpenProofs, WalletSession } from '@sirosfoundation/siros-wallet-core/session.js';
import type { SessionContextValue } from '@/context/SessionContext';
import type { IWscdManagerClient } from '@/lib/wscd-manager';
import { signPresentation } from '@/lib/wscd-manager/presentation';
import i18n from '@/i18n';
import { walletAuthentication, type Authenticate } from './authentication';
import { presentationHistory } from './history';
import { walletInventory, type WalletCapabilities } from './inventory';
import { loadWalletCore } from './load';
import { walletNetwork } from './network';
import { browserProofs, browserProofSupport } from './proofs';
import { createRemote, localAvailable, presentationMode } from './wmp';

export type { PresentationHandlers } from '@sirosfoundation/siros-wallet-core/session.js';

export interface PresentationCapabilities {
	matching?: WalletCapabilities;
	openProofs?: OpenProofs;
	authenticate?: Authenticate;
}

export type WalletCore = Pick<WalletSession, 'present' | 'refreshStatus' | 'dispose'> & {
	readonly strongAuthentication: boolean;
};

/** Bind the unlocked V4 store and deployment policy once. Read committed state on each call. */
export function createWalletCore(
	current: () => SessionContextValue,
	client: IWscdManagerClient,
	{ matching, openProofs, authenticate }: PresentationCapabilities,
): WalletCore {
	const store = () => current().keystore;
	let closed = false;
	let pending: Promise<WalletSession> | undefined;
	async function open() {
		const [, { openWallet }] = await Promise.all([
			loadWalletCore(), import('@sirosfoundation/siros-wallet-core/session.js'),
		]);
		if (closed) throw new Error('Wallet session ended');
		const inventory = walletInventory(store, {
			locales: () => [i18n.resolvedLanguage || 'en', ...navigator.languages],
			...matching,
			proofs: matching?.proofs ?? (openProofs ? undefined : browserProofSupport(store)),
		});
		return openWallet({
			account: inventory.account, inventory,
			check: () => inventory.check!(),
			network: signal => walletNetwork(current, signal),
			mode: () => presentationMode(current),
			localAvailable: () => localAvailable(current),
			createRemote: signal => createRemote(current, signal),
			authenticate: walletAuthentication(store, authenticate),
			sign: request => signPresentation(client, request),
			openProofs: openProofs ?? browserProofs(store),
			save: presentationHistory(current),
		});
	}

	function ready() {
		if (closed) throw Object.assign(new Error('Wallet session ended'), { code: 'wallet_locked' });
		pending ??= open().catch(error => {
			pending = undefined;
			throw error;
		});
		return pending;
	}

	return {
		strongAuthentication: !!authenticate,
		async present(request, handlers) { return (await ready()).present(request, handlers); },
		async refreshStatus(options) { return (await ready()).refreshStatus(options); },
		async dispose() {
			closed = true;
			const wallet = await pending?.catch(() => undefined);
			await wallet?.dispose();
		},
	};
}
