import { displayFields, publicMetadata, type UnlockedWallet } from '@/services/WalletStateView';
import type { InstanceStatus, LiveWallet, MatchDocuments, StoredCredential, WalletMatches, StatusObservation } from '@sirosfoundation/siros-wallet-core';
import type { DcqlQuery } from 'dcql';
import type { LocalStorageKeystore } from '@/services/LocalStorageKeystore';
import type { CurrentSchema } from '@/services/WalletStateSchema';
import { noMatch, type CredentialMatch, type CredentialsMatchedResult } from '../services/credentialMatchResult';
import { loadWalletCore, type WalletNetwork } from './load';
import { requireWebOrigin } from './origin';

type Keystore = Pick<LocalStorageKeystore, 'isOpen' | 'getUserHandleB64u' | 'getCalculatedWalletState'>;
type Credential = Pick<CurrentSchema.WalletStateCredential,
	'credentialId' | 'batchId' | 'instanceId' | 'format' | 'kid' | 'data' | 'credentialIssuerIdentifier' | 'credentialConfigurationId'
>;
type Metadata = Pick<StoredCredential, 'type_metadata' | 'extends' | 'issuer_display' | 'configuration' | 'response'>;

/** Discovery needs only the supported systems and a live per-copy availability check. */
export interface ProofSupport {
	proofSystems: readonly string[];
	available?(id: string): boolean;
}

export interface WalletCapabilities {
	locales?(): readonly string[];
	proofs?: ProofSupport;
	/** Override the software key lookup for wallets with a separate key provider. */
	key?(credential: Credential): InstanceStatus | undefined;
	metadata?(credential: Credential): Metadata | undefined;
	documents?(): MatchDocuments;
	settings?(): LiveWallet['settings'];
}

export interface WalletCandidates extends CredentialsMatchedResult {
	/** Resolve a display choice to the exact instance matched before the chooser opened. */
	resolve(queryId: string, batchId: number): Credential;
	omitted: WalletMatches['omitted'];
}

export type WalletInventory = Awaited<ReturnType<typeof openWalletInventory>>;

type Evidence = Map<string, { copy: Credential; observation: StatusObservation }>;

function sameCopy(a: Credential, b: Credential) {
	return a.credentialId === b.credentialId && a.instanceId === b.instanceId && a.batchId === b.batchId &&
		a.data === b.data && a.kid === b.kid && a.format === b.format &&
		a.credentialIssuerIdentifier === b.credentialIssuerIdentifier &&
		a.credentialConfigurationId === b.credentialConfigurationId;
}

function localKeys(keys: UnlockedWallet['view']['keypairs']) {
	const algorithms = new Map<string, string>();
	for (const { kid, keypair } of keys) {
		const usable = keypair?.kid === kid && keypair.hasPrivateKey && !algorithms.has(kid);
		algorithms.set(kid, usable ? keypair.alg : '');
	}
	return ({ kid }: Credential): InstanceStatus => {
		if (!kid) return { status: 'unbound' };
		const algorithm = algorithms.get(kid);
		return algorithm ? { status: 'signature', key_id: kid, algorithm } : { status: 'key_unavailable' };
	};
}

// A V4 entry can contain secret seeds and private extensions. Keep them out of matching and selection.
function instance(c: CurrentSchema.WalletStateCredential): Credential {
	const { credentialId, batchId, instanceId, format, kid, data, credentialIssuerIdentifier, credentialConfigurationId } = c;
	return { credentialId, batchId, instanceId, format, kid, data, credentialIssuerIdentifier, credentialConfigurationId };
}

export function displayMetadata(entries: CurrentSchema.CredentialMetadataEntry[] = []) {
	const fields = new Map<string, unknown>();
	for (const { type, value } of entries) {
		if (!displayFields.has(type)) continue;
		if (fields.has(type)) throw new Error('Ambiguous credential metadata');
		fields.set(type, value);
	}
	return fields.size ? publicMetadata(Object.fromEntries(fields)) : undefined;
}

// Keep issuance sources separate so Rust resolves every property in the requested locale.
function registration(credential: Credential, entries: CurrentSchema.CredentialMetadataEntry[] = [], metadata: Metadata = {}): StoredCredential {
	const { credentialId, format, data, kid } = credential;
	function source(name: 'configuration' | 'response' | 'issuer_display') {
		const matches = entries.filter(entry => entry.type === 'org.siros.issuance.' + name);
		if (!matches.length) return;
		const [{ value }] = matches;
		try {
			if (matches.length !== 1 || typeof value !== 'string') throw new Error();
			const doc = JSON.parse(value);
			if (name === 'issuer_display' && Array.isArray(doc)) return publicMetadata(doc);
			if (name !== 'issuer_display' && doc && typeof doc === 'object' && !Array.isArray(doc)) {
				return publicMetadata(Object.fromEntries(Object.entries(doc).filter(([key]) => displayFields.has(key))));
			}
		} catch {
			// Parse errors can contain private text. Return a fixed error to the caller.
		}
		throw new Error('Invalid credential metadata');
	}
	return {
		id: String(credentialId), format, data, key_id: kid || undefined,
		type_metadata: metadata.type_metadata, extends: metadata.extends,
		issuer_display: metadata.issuer_display ?? source('issuer_display'),
		configuration: metadata.configuration ?? source('configuration'),
		response: metadata.response ?? source('response') ?? displayMetadata(entries),
	};
}

/** Open once per unlocked account. Always supply the latest keystore, including on logout. */
export async function openWalletInventory(current: () => Keystore | null, host: WalletCapabilities = {}) {
	const owner = current();
	const account = owner?.isOpen() && owner.getUserHandleB64u();
	if (!account) throw new Error('Wallet locked');
	const [{ createMatcher }, { wording }] = await Promise.all([
		loadWalletCore(), import('@sirosfoundation/siros-wallet-core/wording.js'),
	]);
	const matcher = createMatcher();
	let closed = false;

	function close() {
		if (!closed) matcher.free();
		closed = true;
	}

	function currentState() {
		const store = current();
		const state = !closed && store?.isOpen() && store.getUserHandleB64u() === account && store.getCalculatedWalletState();
		if (!state) {
			close();
			throw new Error('Wallet session ended');
		}
		return state;
	}

	function register() {
		const state = currentState();
		const records: StoredCredential[] = [];
		const instances = new Map<string, Credential>();
		for (const item of state.credentials) {
			const credential = instance(item);
			const stored = registration(credential, item.metadata, host.metadata?.(credential));
			records.push(stored);
			instances.set(stored.id, credential);
		}
		const documents = host.documents?.();
		matcher.register(records, documents);
		return { state, records, instances, documents };
	}

	function snapshot(batches?: ReadonlySet<string>, statusSource?: Evidence | { pending: Map<string, Credential> }, proofs = host.proofs) {
		const { state, records, instances, documents } = register();
		const live: LiveWallet = { instances: [], settings: host.settings?.() ?? {} };
		const key = host.key ?? localKeys(state.keypairs);
		const checks = new Map(matcher.statusChecks().map(check => [check.id, check]));
		const now = Math.floor(Date.now() / 1000);
		let hasLists = false;
		for (const stored of records) {
			const credential = instances.get(stored.id)!;
			if (batches && !batches.has(String(credential.batchId))) continue;
			// A live wallet entry alone cannot satisfy an issuer status check.
			const check = checks.get(stored.id);
			if (check) {
				if (!statusSource) continue;
				if (check.list) hasLists = true;
				if ('pending' in statusSource) {
					if (!credential.credentialIssuerIdentifier || !check.list) continue;
					statusSource.pending.set(stored.id, credential);
				} else {
					const proof = statusSource.get(stored.id);
					if (!proof || !sameCopy(proof.copy, credential)) continue;
					const { issuedAt, expiresAt, status } = proof.observation;
					if (now < issuedAt || (expiresAt != null && now >= expiresAt)) continue;
					if (status !== 'valid') {
						live.instances.push({ id: stored.id, status });
						continue;
					}
				}
			}
			const capability = key(credential) ?? { status: 'key_unavailable' };
			live.instances.push({ ...capability, id: stored.id });
		}
		if (proofs) {
			const settings = live.settings;
			const allowed = settings?.proof_systems;
			const systems = allowed ? proofs.proofSystems.filter(id => allowed.includes(id)) : [...proofs.proofSystems];
			const enabled = settings?.proofs !== false && systems.length > 0;
			const { available } = proofs;
			const ids = settings?.proof_credentials ?? [...instances.keys()];
			live.settings = {
				...settings,
				proofs: enabled,
				proof_systems: systems,
				proof_credentials: enabled && available ? ids.filter(id => instances.has(id) && available(id)) : settings?.proof_credentials,
			};
		}
		return { records, instances, presentations: state.presentations, live, documents, hasLists };
	}

	function match(query: DcqlQuery.Input, selectedBatchIds: readonly string[] = []): WalletCandidates {
		const input = JSON.stringify(query);
		const batches = selectedBatchIds.length ? new Set(selectedBatchIds) : undefined;
		function search() {
			const { instances, live, presentations } = snapshot(batches);
			const result = matcher.match(input, live);
			const uses = new Map<number, number>();
			for (const { usedCredentialIds } of presentations) {
				for (const id of new Set(usedCredentialIds)) uses.set(id, (uses.get(id) ?? 0) + 1);
			}
			const count = (c: Credential) => uses.get(c.credentialId) ?? 0;
			const choices = new Map<string, Map<number, Credential>>();
			for (const { query: id, ids } of result.candidates) {
				const options = new Map<number, Credential>();
				for (const ref of ids) {
					const candidate = instances.get(ref);
					if (!candidate) throw new Error('Missing wallet instance');
					const previous = options.get(candidate.batchId);
					if (!previous || count(candidate) < count(previous) ||
						(count(candidate) === count(previous) && candidate.instanceId < previous.instanceId)) {
						options.set(candidate.batchId, candidate);
					}
				}
				choices.set(id, options);
			}
			return { result, choices, count };
		}

		const before = search();
		const matches: CredentialMatch[] = [];
		for (const [id, options] of before.choices) {
			for (const { batchId, format } of options.values()) {
				matches.push({ input_descriptor_id: id, credential_id: String(batchId), format });
			}
		}
		if (batches && [...batches].some(batch => !matches.some(match => match.credential_id === batch))) {
			throw new Error('Wallet selection changed');
		}
		const display = before.result.satisfiable ? { matches } : noMatch(
			query, matches.length > 0, query.credentials.filter(c => !before.choices.get(c.id)?.size),
		);
		return {
			...display,
			omitted: before.result.omitted,
			resolve(id, batchId) {
				const pinned = before.choices.get(id)?.get(batchId);
				const after = search();
				const live = after.choices.get(id)?.get(batchId);
				if (!before.result.satisfiable || !after.result.satisfiable || !pinned || !live ||
					!sameCopy(live, pinned) || before.count(pinned) !== after.count(live)) throw new Error('Wallet selection changed');
				return live;
			},
		};
	}

	// PaSO renders the payment while matching. Use the same resources as the approval screen.
	function localized(live: LiveWallet): LiveWallet {
		const settings = live.settings;
		if (settings?.wording) return live;
		return { ...live, settings: { ...settings, wording: wording(host.locales?.()) } };
	}

	function matchDcApi(protocol: string, data: string, verifiedOrigin: string) {
		requireWebOrigin(verifiedOrigin);
		return matcher.matchDcApi(protocol, data, verifiedOrigin, localized(snapshot().live));
	}

	// Only the planning callback can see unchecked copies. Evidence never crosses presentations.
	function operation(network: WalletNetwork) {
		const verified: Evidence = new Map();
		const pending = new Map<string, Credential>();

		async function refresh(ids: Iterable<string>) {
			const issuers: Record<string, string> = Object.create(null);
			const previous = new Map<string, number>();
			const now = Math.floor(Date.now() / 1000);
			for (const id of ids) {
				const copy = pending.get(id);
				if (!copy) continue;
				const old = verified.get(id)?.observation;
				if (old) {
					if (old.issuedAt <= now && old.expiresAt != null && now < old.expiresAt) continue;
					previous.set(id, old.issuedAt);
					verified.delete(id);
				}
				issuers[id] = copy.credentialIssuerIdentifier;
			}
			const requested = Object.keys(issuers);
			if (!requested.length) return;
			const { instances } = register();
			for (const id of requested) {
				const live = instances.get(id);
				if (!live || !sameCopy(live, pending.get(id)!)) throw new Error('Wallet copy changed');
			}
			const results = await matcher.resolveStatus(issuers, network);
			currentState();
			for (const observation of results) {
				const { id } = observation;
				if (issuers[id] && observation.issuedAt >= (previous.get(id) ?? 0)) {
					verified.set(id, { copy: pending.get(id)!, observation });
				}
			}
		}
		return { refresh, reading: (proofs?: ProofSupport) => reading(verified, pending, proofs) };
	}

	// Give approval a stable reference to the exact credential and key last shown by Rust.
	function reading(verified: Evidence, pending: Map<string, Credential>, proofs?: ProofSupport) {
		const before = snapshot(undefined, verified, proofs);
		const result = matcher.read(localized(before.live));
		// Host caches may update documents in place while the user is reviewing the plan.
		function context(state: typeof before) {
			const { wording, issuer_trust_store, payment_metadata, paso } = state.live.settings ?? {};
			return JSON.stringify([state.documents, wording ?? host.locales?.(), issuer_trust_store, payment_metadata, paso?.version]);
		}
		const reviewed = context(before);
		function revision(state: typeof before, id: string) {
			const record = state.records.find(row => row.id === id);
			const key = state.live.instances.find(row => row.id === id);
			const used = state.presentations.filter(p => p.usedCredentialIds.some(ref => String(ref) === id));
			const settings = state.live.settings;
			return JSON.stringify([state.instances.get(id), record, key, used.map(p => p.presentationId),
				settings?.proofs, settings?.proof_systems, settings?.proof_credentials?.includes(id)]);
		}
		return {
			result,
			candidates() {
				if (!before.hasLists) return null;
				pending.clear();
				const { live } = snapshot(undefined, { pending }, proofs);
				return pending.size ? matcher.read(localized(live)) : null;
			},
			check(ids: Iterable<string>) {
				const after = snapshot(undefined, verified, proofs);
				if (reviewed !== context(after)) throw new Error('Review metadata changed');
				for (const id of ids) {
					if (!before.instances.has(id) || revision(before, id) !== revision(after, id)) {
						throw new Error('Approved wallet copy changed');
					}
				}
			},
			key(id: string, algorithm: string) {
				const key = before.live.instances.find(row => row.id === id);
				if (key?.status !== 'signature' || key.algorithm !== algorithm) throw new Error('Key unavailable');
				return key.key_id;
			},
		};
	}

	// Loading may have crossed a lock or account switch.
	currentState();
	return {
		account,
		check: () => { currentState(); },
		close,
		operation,
		match,
		matchDcApi,
	};
}
