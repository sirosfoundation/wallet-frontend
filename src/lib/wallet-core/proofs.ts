// Copyright 2026 SIROS Foundation. BSD 2-Clause License.
import { BASE_PATH } from '@/config';
import revision from '../../../.siros-wallet-core-rev?raw';
import type { ProofSupport } from './inventory';
import type { OpenProofs, ProofProvider } from './present';

import type { LocalStorageKeystore } from '@/services/LocalStorageKeystore';

type Witnesses = Pick<LocalStorageKeystore, 'hasProofSeed' | 'readProofSeed'>;
type Prover = Pick<ProofProvider, 'proofSystems' | 'prove' | 'close'>;

/** Probing the configured systems must never instantiate a worker or ask for a seed. */
export function browserProofSupport(current: () => Pick<Witnesses, 'hasProofSeed'>, systems: readonly string[] = import.meta.env.SIROS_PROOF_SYSTEMS ?? []): ProofSupport | undefined {
	if (!systems.length || typeof Worker === 'undefined') return;
	return { proofSystems: systems, available: id => current().hasProofSeed(id) };
}

/** The staged browser package and the wallet share one revision. No worker or circuit
 * is loaded until a reviewed and authenticated proof actually needs it. */
export function browserProofs(current: () => Witnesses, systems?: readonly string[]): OpenProofs {
	return ({ account, signal }) => {
		const support = browserProofSupport(current, systems);
		if (!support) return;
		let closed = false;
		let prover: Prover | undefined;
		async function start() {
			const base = new URL(BASE_PATH.replace(/\/?$/, '/'), window.location.origin);
			if (base.origin !== window.location.origin) throw new Error('Invalid wallet base path');
			const module = new URL(`wallet-prover/${revision.trim()}/index.js`, base);
			const { createZkpProver }: { createZkpProver(): Prover } = await import(/* @vite-ignore */ module.href);
			signal.throwIfAborted();
			if (closed) throw new Error('Proof operation ended');
			return prover ??= createZkpProver();
		}
		return {
			...support,
			seed: id => current().readProofSeed(account, id, signal),
			async prove(job) {
				const active = prover ?? await start();
				signal.throwIfAborted();
				if (closed) throw new Error('Proof operation ended');
				return active.prove(job);
			},
			close() {
				closed = true;
				prover?.close();
			},
		};
	};
}
