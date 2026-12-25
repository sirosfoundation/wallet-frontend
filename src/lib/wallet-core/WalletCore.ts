// Copyright 2026 SIROS Foundation. BSD 2-Clause License.
import init, { type AuthenticationResult, type AuthenticationStrength } from '@sirosfoundation/siros-wallet-core';
import wasm from '@sirosfoundation/siros-wallet-core/engine_adapter_wasm_bg.wasm?url';
import { openWallet, type OpenProofs, type WalletSession } from '@sirosfoundation/siros-wallet-core/session.js';
import { sirosInventory, type SirosMatching } from '@sirosfoundation/siros-wallet-core/siros.js';
import { TokenStatus } from '@sirosfoundation/token-status-list';
import { APP_VERSION, BASE_PATH } from '@/config';
import type { PickerCard } from '@sirosfoundation/siros-wallet-core/inventory.js';
import type { ExtendedVcEntity } from '@/context/CredentialsContext';
import { forbidsReuse } from '@/lib/openid-reissuance/rules';
import { isUsableInstance } from '@/lib/verifiable-credentials/instances';
import { type CurrentSchema, WalletStateExtension } from '@/services/WalletStateSchema';
import { parseOID4VCIRefreshEntry } from '@/services/extensions/oid4vci-refresh';
import type { SessionContextValue } from '@/context/SessionContext';
import type { IWscdManagerClient } from '@/lib/wscd-manager';
import { WalletStateUtils } from '@/services/WalletStateUtils';
import i18n from '@/i18n';
import { androidAuthentication } from '@/lib/native-wrapper/authentication';
import { walletNetwork } from './network';

export type { PresentationHandlers } from '@sirosfoundation/siros-wallet-core/session.js';

export interface PresentationCapabilities {
	matching?: SirosMatching;
	openProofs?: OpenProofs;
	authenticate?(request: { account: string; need: AuthenticationStrength; signal: AbortSignal }): Promise<AuthenticationResult | null>;
}

export type WalletCore = Pick<WalletSession, 'present' | 'refreshStatus' | 'dispose'> & {
	readonly strongAuthentication: boolean;
	picker(): Promise<Map<string, PickerCard>>;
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

// Reissuance policy is part of the wallet, independent of the verifier. Read
// usage from committed history even before cards load or a status update renders.
// Cached status may exclude a copy. Only the SDK's verified evidence can admit it.
export function presentableCopies(state: CurrentSchema.WalletState, cards?: ExtendedVcEntity[] | null) {
	const entries = state.extensions?.[WalletStateExtension.OID4VCI_REFRESH];
	const lastUse = new Map<number, number>();
	for (const { usedCredentialIds, presentationTimestampSeconds } of state.presentations) {
		for (const id of usedCredentialIds) {
			lastUse.set(id, Math.max(lastUse.get(id) ?? 0, presentationTimestampSeconds));
		}
	}
	const batches = new Map<number, CurrentSchema.WalletStateCredential[]>();
	for (const copy of state.credentials) {
		if (!batches.has(copy.batchId)) batches.set(copy.batchId, []);
		batches.get(copy.batchId)!.push(copy);
	}
	const visible = new Map(cards?.map(card => [card.batchId, card]));
	const excluded = new Set<number>();
	for (const [id, copies] of batches) {
		const card = visible.get(id);
		const known = card && copies.some(c => c.credentialId === card.credentialId && c.data === card.data);
		const blocked = known && (card.isExpired || TokenStatus.isBlocked(card.status));
		const statuses = new Map(known ? card.instances.map(i => [i.credentialId, i.status]) : []);
		const signed = known && card.parsedCredential.validityInfo?.signed;
		const issuedAt = signed ? Math.floor(signed.getTime() / 1000) : 0;
		const once = copies.length > 1 && forbidsReuse(parseOID4VCIRefreshEntry(entries?.[id])?.reusePolicy);
		for (const { credentialId } of copies) {
			const used = once && (lastUse.get(credentialId) ?? -1) >= issuedAt;
			const status = statuses.get(credentialId);
			if (blocked || !isUsableInstance({ sigCount: Number(used), status })) excluded.add(credentialId);
		}
	}
	return excluded.size ? state.credentials.filter(c => !excluded.has(c.credentialId)) : state.credentials;
}

/** current() belongs to one unlock and throws after a lock, tenant or account change. */
export function createWalletCore(
	current: () => SessionContextValue,
	client: Pick<IWscdManagerClient, 'signPresentation'>,
	{ matching, openProofs, authenticate }: PresentationCapabilities,
	cards?: () => ExtendedVcEntity[] | null | undefined,
): WalletCore {
	const android = androidAuthentication();
	// Test wallets assume PIN + possession after fresh passkey user verification.
	// WebAuthn UV does not identify a PIN, its length, or a hardware key.
	const testPin = !window.nativeWrapper && (import.meta.env.MODE === 'test'
		|| (import.meta.env.DEV && import.meta.env.VITE_TEST_PASSKEY_PIN === 'true'));
	async function open() {
		await init({ module_or_path: wasm });
		const account = current().keystore.getUserHandleB64u();
		if (!account) throw new Error('Wallet locked');
		return openWallet({
			account, check: current,
			...walletNetwork(current),
			...sirosInventory({
				account, prover, openProofs,
				locales: () => [i18n.resolvedLanguage || 'en'],
				...matching,
				settings: () => ({ paso: APP_VERSION ? { version: APP_VERSION } : undefined, ...matching?.settings?.() }),
				read() {
					const state = current().keystore.getCalculatedWalletState();
					if (!state) throw new Error('Wallet locked');
					return {
						credentials: presentableCopies(state, cards?.()), presentations: state.presentations,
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
			confirmPicker: !authenticate && android ? (details, signal) => android(signal, details) : undefined,
			async authenticate({ need }, signal) {
				try {
					if (authenticate) return await authenticate({ account, need, signal });
					if (need === 'strong' && !testPin) {
						current();
						const result = await android?.(signal);
						current();
						return signal.aborted ? null : result ?? null;
					}
					await current().keystore.verifyPasskey(signal);
					current();
					signal.throwIfAborted();
					const factors: AuthenticationResult['factors'] = [];
					if (testPin) factors.push({ category: 'knowledge', method: 'pin' });
					factors.push({ category: 'possession', holder: 'software' });
					return { completed_at: Math.floor(Date.now() / 1000), factors };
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
		strongAuthentication: !!authenticate || !!android || testPin,
		async picker() {
			const wallet = await ready();
			await wallet.refreshStatus({ onlyStale: true });
			return wallet.picker();
		},
		async present(request, handlers) { return (await ready()).present(request, handlers); },
		async refreshStatus(options) { return (await ready()).refreshStatus(options); },
		async dispose() { await (await session?.catch(() => undefined))?.dispose(); },
	};
}
