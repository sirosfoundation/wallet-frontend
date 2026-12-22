// Copyright 2026 SIROS Foundation. BSD 2-Clause License.
import type { JsonValue } from '@sirosfoundation/siros-wallet-core';
import { BASE_PATH } from '@/config';
import type { LocalStorageKeystore } from '@/services/LocalStorageKeystore';
import type { ProofSupport } from './inventory';
import { Declined, loadWalletCore } from './load';
import type { OpenProofs, ProofProvider } from '@sirosfoundation/siros-wallet-core/session.js';

type Inventory = Pick<LocalStorageKeystore, 'getCalculatedWalletState'>;
type Witnesses = Inventory & Pick<LocalStorageKeystore, 'getWalletSession' | 'getUserHandleB64u'>;
type Prover = Pick<ProofProvider, 'proofSystems' | 'prove' | 'close'>;

type Credentials = NonNullable<ReturnType<Inventory['getCalculatedWalletState']>>['credentials'];

// Discovery checks only the metadata type. Never read an opening for an ambiguous copy.
function auxiliary(entry: Credentials[number]) {
	if (!Array.isArray(entry.metadata)) return;
	const aux = entry.metadata.filter(item => item?.type === 'auxiliary_data');
	return aux.length === 1 ? aux[0] : undefined;
}

export function browserProofSupport(current: () => Inventory, systems: readonly string[] = import.meta.env.SIROS_PROOF_SYSTEMS ?? []): ProofSupport | undefined {
	if (!systems.length || typeof Worker === 'undefined') return;
	// Each commit replaces the credential list. Index only presence, never the opening.
	const available = new WeakMap<Credentials, Map<string, boolean>>();
	return {
		proofSystems: systems,
		available(id) {
			const entries = current().getCalculatedWalletState()?.credentials;
			if (!entries) return false;
			let index = available.get(entries);
			if (!index) {
				index = new Map();
				for (const entry of entries) {
					const key = String(entry.credentialId);
					index.set(key, !index.has(key) && !!auxiliary(entry));
				}
				available.set(entries, index);
			}
			return index.get(id) === true;
		},
	};
}

/** Load one browser prover per presentation, only after authentication. */
export function browserProofs(current: () => Witnesses, systems?: readonly string[]): OpenProofs {
	const epoch = current().getWalletSession();
	return ({ account, signal }) => {
		const support = browserProofSupport(current, systems);
		if (!support) return;
		let closed = false;
		let prover: Prover | undefined;
		function active() {
			const store = current();
			return !closed && !signal.aborted && !!account && epoch !== null &&
				store.getWalletSession() === epoch && store.getUserHandleB64u() === account;
		}
		async function start() {
			const base = new URL(BASE_PATH.replace(/\/?$/, '/'), window.location.origin);
			if (base.origin !== window.location.origin) throw new Error('Invalid wallet base path');
			const module = new URL(`wallet-prover/${import.meta.env.SIROS_CORE_REVISION}/index.js`, base);
			const { createZkpProver }: { createZkpProver(): Prover } = await import(/* @vite-ignore */ module.href);
			if (!active()) throw new Declined();
			return prover ??= createZkpProver();
		}
		return {
			...support,
			async seed(id) {
				if (!active()) throw new Declined();
				const state = current().getCalculatedWalletState();
				const copies = state?.credentials.filter(c => String(c.credentialId) === id);
				if (copies?.length !== 1) throw new Declined();
				const aux = auxiliary(copies[0]);
				if (!aux) throw new Declined();
				try {
					const { proofSeed } = await loadWalletCore();
					if (!active() || current().getCalculatedWalletState() !== state) throw new Declined();
					const { value } = aux;
					if (!Array.isArray(value)) throw new Declined();
					const bytes = proofSeed(copies[0].data, value as JsonValue[]);
					if (!active() || current().getCalculatedWalletState() !== state || bytes.length !== 16) {
						bytes.fill(0);
						throw new Declined();
					}
					return bytes;
				} catch {
					throw new Declined();
				}
			},
			async prove(job) {
				if (!active()) throw new Declined();
				const worker = prover ?? await start();
				if (!active()) throw new Declined();
				return worker.prove(job);
			},
			close() {
				closed = true;
				prover?.close();
			},
		};
	};
}
