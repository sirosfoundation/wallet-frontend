// Copyright 2026 SIROS Foundation. BSD 2-Clause License.
import type {
	PresentationRequest, ReviewChoice, ReviewOption, ReviewScreen, SignPurpose, WalletHost,
} from '@sirosfoundation/siros-wallet-core';
import type { IWscdManagerClient } from '@/lib/wscd-manager';
import type { ProofSupport, WalletInventory } from './inventory';
import { Declined, loadWalletCore, withWallet } from './load';
import type { PresentationNetwork } from './network';
import { requireWebOrigin } from './origin';

/** One prover per presentation. Seed reads return a fresh, disposable buffer. */
export type ProofProvider = ProofSupport & Required<Pick<WalletHost, 'seed' | 'prove'>> & {
	close(): void;
};
/** Return undefined when this account has no protected seed reader. */
type OptionalProofs = ProofProvider | undefined;
export type OpenProofs = (scope: { account: string; signal: AbortSignal }) => OptionalProofs | Promise<OptionalProofs>;
export type PresentationServices = PresentationNetwork & {
	signal: AbortSignal;
	keys: Pick<IWscdManagerClient, 'signApproved'>;
	review(screen: ReviewScreen): Promise<ReviewChoice | null>;
	authenticate: NonNullable<WalletHost['authentication']>;
	heldError: NonNullable<WalletHost['act']>;
	save(audience: string, selected: ReviewOption[], check: () => void): Promise<void>;
	openProofs?: OpenProofs;
};

function purpose(option: ReviewOption): SignPurpose {
	switch (option.format) {
		case 'dc+sd-jwt': case 'vc+sd-jwt': return 'sd_jwt_key_binding';
		case 'mso_mdoc': return 'mdoc_device_authentication';
		case 'zkp_req': return 'zkp_statement';
		default: throw new Error('Unsupported signing purpose');
	}
}

type Operation = ReturnType<WalletInventory['operation']>;
type Reading = ReturnType<Operation['reading']>;

function approval(screen: ReviewScreen, choice: ReviewChoice, reading: Reading) {
	const plan = screen.plans[choice.plan];
	if (!plan || plan.slots.length !== choice.slots.length) throw new Error('Invalid review plan');
	const selected = plan.slots.flatMap((slot, i) => choice.slots[i].map(index => slot.options[index]));
	const ids = new Set(selected.map(option => option.credential_id));
	if (!ids.size) throw new Declined();
	return {
		audience: screen.verifier.id, selected, ids, reading,
		allows: (id: string, action: SignPurpose) =>
			selected.some(option => id === option.credential_id && purpose(option) === action),
	};
}

/** One operation per account. Rust owns the plans, transaction bytes and response. */
export async function present(inventory: WalletInventory, request: PresentationRequest, services: PresentationServices) {
	const { signal, openProofs } = services;
	signal.throwIfAborted();
	if (typeof request !== 'string') requireWebOrigin(request.verifiedOrigin);
	inventory.check();
	const proofs = await openProofs?.({ account: inventory.account, signal });
	if (!proofs) return run(inventory, request, services);

	// wallet.cancel() cannot interrupt a worker that is already proving.
	let closed = false;
	function close() {
		if (closed) return;
		closed = true;
		proofs?.close();
	}
	signal.addEventListener('abort', close, { once: true });
	try {
		return await run(inventory, request, services, proofs);
	} finally {
		signal.removeEventListener('abort', close);
		close();
	}
}

async function run(inventory: WalletInventory, request: PresentationRequest, services: PresentationServices, proofs?: ProofProvider) {
	let { signal } = services;
	function check() {
		signal.throwIfAborted();
		inventory.check();
	}
	check();
	const { WasmEngine } = await loadWalletCore();
	check();
	let flow: string | undefined;
	const operation = inventory.operation(services);
	let reading: Reading | undefined;
	let approved: ReturnType<typeof approval> | undefined;
	let authenticated = false;
	const proofSystems = proofs ? [...proofs.proofSystems] : [];

	function authorized() {
		check();
		if (!approved || !authenticated) throw new Declined();
		approved.reading.check(approved.ids);
		return approved;
	}
	const host: WalletHost = {
		async wallet({ flow_id }) {
			check();
			if (flow !== undefined && flow !== flow_id) throw new Declined();
			flow = flow_id;
			reading = operation.reading({ proofSystems, available: proofs?.available });
			return reading.result;
		},
		status: {
			async candidates({ flow_id }) {
				check();
				if (!reading || flow_id !== flow) throw new Declined();
				return reading.candidates();
			},
			async refresh(ids) {
				check();
				await operation.refresh(ids);
				check();
			},
		},
		async review(screen) {
			check();
			approved = undefined;
			authenticated = false;
			if (!reading) throw new Declined();
			const shown = reading;
			const choice = await services.review(screen);
			check();
			if (!choice) throw new Declined();
			approved = approval(screen, choice, shown);
			approved.reading.check(approved.ids);
			return choice;
		},
		async authentication(ask) {
			check();
			if (!approved || ask.flow_id !== flow) throw new Declined();
			const result = await services.authenticate(ask);
			check();
			await operation.refresh(approved.ids);
			check();
			approved.reading.check(approved.ids);
			authenticated = true;
			return result;
		},
		async sign(ask) {
			const permit = authorized();
			const id = ask.key_id;
			if (!id || ask.flow_id !== flow || !permit.allows(id, ask.purpose)) throw new Declined();
			const kid = permit.reading.key(id, ask.algorithm);
			const signature = await services.keys.signApproved(kid, new Uint8Array(ask.to_sign), ask.algorithm, authorized);
			authorized();
			return { signature: Array.from(signature) };
		},
		async act(ask) {
			check();
			approved = undefined;
			authenticated = false;
			return services.heldError(ask);
		},
	};
	if (proofs) {
		host.proofSystems = proofSystems;
		host.seed = async id => {
			if (!authorized().allows(id, 'zkp_statement')) throw new Declined();
			const seed = await proofs.seed(id);
			if (!(seed instanceof Uint8Array)) throw new Declined();
			try {
				authorized();
				if (seed.byteLength !== 16) throw new Declined();
				return new Uint8Array(seed);
			} finally {
				if (seed.byteLength) seed.fill(0);
			}
		};
		host.prove = async job => {
			try {
				if (!authorized().selected.some(option => option.format === 'zkp_req')) throw new Declined();
				const answer = await proofs.prove(job);
				authorized();
				return answer;
			} finally {
				if (job.byteLength) job.fill(0);
			}
		};
	}

	check();
	const channel = typeof request === 'string' ? await services.createRemote?.() : undefined;
	if (channel) signal = AbortSignal.any([signal, channel.failed]);
	try {
		return await withWallet(WasmEngine, inventory.account, { ...services, signal }, host, async wallet => {
			const outcome = channel && typeof request === 'string'
				? await wallet.presentRemote(request, channel)
				: await wallet.present(request);
			check();
			if (outcome.status === 'presented') {
				const permit = authorized();
				const used = new Set(outcome.credential_ids);
				if (used.size !== permit.ids.size || [...used].some(id => !permit.ids.has(id))) {
					throw new Error('Presented copies differ from approval');
				}
				await services.save(permit.audience, permit.selected, check);
				check();
			}
			return outcome;
		});
	} finally {
		await channel?.cancel();
	}
}
