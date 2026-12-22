// Copyright 2026 SIROS Foundation. BSD 2-Clause License.
import init, { type AuthenticationResult, type AuthenticationStrength } from '@sirosfoundation/siros-wallet-core';
import wasm from '@sirosfoundation/siros-wallet-core/engine_adapter_wasm_bg.wasm?url';
import { openWallet, type OpenProofs, type WalletSession } from '@sirosfoundation/siros-wallet-core/session.js';
import { sirosInventory, type SirosMatching } from '@sirosfoundation/siros-wallet-core/siros.js';
import { BASE_PATH } from '@/config';
import type { SessionContextValue } from '@/context/SessionContext';
import type { IWscdManagerClient } from '@/lib/wscd-manager';
import { WalletStateUtils } from '@/services/WalletStateUtils';
import i18n from '@/i18n';
import { walletNetwork } from './network';

export type { PresentationHandlers } from '@sirosfoundation/siros-wallet-core/session.js';

export interface PresentationCapabilities {
	matching?: SirosMatching;
	openProofs?: OpenProofs;
	authenticate?(request: { account: string; need: AuthenticationStrength; signal: AbortSignal }): Promise<AuthenticationResult | null>;
}

export type WalletCore = Pick<WalletSession, 'present' | 'refreshStatus' | 'dispose'> & {
	readonly strongAuthentication: boolean;
};

const prover = {
	proofSystems: typeof Worker === 'undefined' ? [] : import.meta.env.SIROS_PROOF_SYSTEMS ?? [],
	async load() {
		const base = new URL(BASE_PATH.replace(/\/?$/, '/'), window.location.origin);
		if (base.origin !== window.location.origin) throw new Error('Invalid wallet base path');
		const url = new URL(`wallet-prover/${import.meta.env.SIROS_CORE_REVISION}/index.js`, base);
		return (await import(/* @vite-ignore */ url.href)).createZkpProver;
	},
};

/** current() belongs to one unlock and throws after a lock, tenant or account change. */
export function createWalletCore(
	current: () => SessionContextValue,
	client: Pick<IWscdManagerClient, 'signPresentation'>,
	{ matching, openProofs, authenticate }: PresentationCapabilities,
): WalletCore {
	async function open() {
		await init({ module_or_path: wasm });
		const account = current().keystore.getUserHandleB64u();
		if (!account) throw new Error('Wallet locked');
		return openWallet({
			account, check: current,
			...walletNetwork(current),
			...sirosInventory({
				account, prover, openProofs,
				locales: () => [i18n.resolvedLanguage || 'en', ...navigator.languages],
				...matching,
				read() {
					const state = current().keystore.getCalculatedWalletState();
					if (!state) throw new Error('Wallet locked');
					return {
						credentials: state.credentials, presentations: state.presentations,
						get keys() {
							return state.keypairs.map(({ kid, keypair }) => {
								const { kty, crv, x, y, n, e } = keypair?.publicKey ?? {};
								const algorithm = keypair?.kid === kid && keypair.privateKey?.d ? keypair.alg : undefined;
								return { kid, algorithm, version: JSON.stringify([kty, crv, x, y, n, e]) };
							});
						},
					};
				},
			}),
			async authenticate({ need }, signal) {
				try {
					if (authenticate) return await authenticate({ account, need, signal });
					// A passkey verifies presence. It cannot attest a second factor category.
					if (need !== 'presence') return null;
					await current().keystore.verifyPasskey(signal);
					return { completed_at: Math.floor(Date.now() / 1000), factors: [{ category: 'possession', holder: 'software' }] };
				} catch { return null; }
			},
			sign: request => client.signPresentation(request),
			async save(audience, selected, check) {
				const transactionId = WalletStateUtils.getRandomUint32();
				const ids = new Set(selected.map(option => Number(option.credential_id)));
				const [, encrypted, commit] = await current().keystore.addPresentations(
					Array.from(ids, id => ({ transactionId, audience, usedCredentialIds: [id], data: '' })),
				);
				check();
				await current().api.updatePrivateData(encrypted);
				check();
				await commit();
			},
		});
	}

	let session: Promise<WalletSession> | undefined;
	const ready = () => session ??= open().catch(error => {
		session = undefined;
		throw error;
	});
	return {
		strongAuthentication: !!authenticate,
		async present(request, handlers) { return (await ready()).present(request, handlers); },
		async refreshStatus(options) { return (await ready()).refreshStatus(options); },
		async dispose() { await (await session?.catch(() => undefined))?.dispose(); },
	};
}
