// Copyright 2026 SIROS Foundation. BSD 2-Clause License.
import type { JsonValue } from '@sirosfoundation/siros-wallet-core';
import { Declined, loadWalletCore } from '@/lib/wallet-core/load';
import type { CurrentSchema } from './WalletStateSchema';

type Credential = CurrentSchema.WalletStateCredential;
type Metadata = CurrentSchema.CredentialMetadataEntry;

export const displayFields = new Set(['display', 'claims', 'category', 'transaction_data_types']);
const sources = new Set(['org.siros.issuance.configuration', 'org.siros.issuance.response', 'org.siros.issuance.issuer_display']);
const protectedFields = new Set(['org.siros.secret_seed', 'auxiliary_data', 'secret_seed', 'refresh_token', 'dpop_jwk']);

// Synchronized display arrays can themselves contain protected members.
export function publicMetadata(document: unknown) {
	return JSON.stringify(document, (key, value) => {
		if (protectedFields.has(key) || (key === 'type' && protectedFields.has(value))) {
			throw new Error('Protected credential metadata');
		}
		return value;
	});
}

function visibleMetadata(entries?: Metadata[]): Metadata[] {
	const visible: Metadata[] = [];
	if (!Array.isArray(entries)) return visible;
	for (const entry of entries) {
		const type = entry?.type;
		try {
			if (displayFields.has(type)) {
				visible.push({ type, value: JSON.parse(publicMetadata(entry.value)) });
			} else if (sources.has(type) && typeof entry.value === 'string') {
				const source = JSON.parse(entry.value);
				if (type === 'org.siros.issuance.issuer_display') {
					if (Array.isArray(source)) visible.push({ type, value: publicMetadata(source) });
				} else if (source && typeof source === 'object' && !Array.isArray(source)) {
					const fields = Object.entries(source).filter(([name]) => displayFields.has(name));
					visible.push({ type, value: publicMetadata(Object.fromEntries(fields)) });
				}
			}
		} catch {
			// A malformed or protected display source is unavailable. Parse errors may contain secrets.
		}
	}
	return visible;
}

function visibleCredential(c: Credential): Credential {
	const { credentialId, format, data, kid, batchId, instanceId, credentialIssuerIdentifier, credentialConfigurationId } = c;
	const metadata = visibleMetadata(c.metadata);
	return { credentialId, format, data, kid, batchId, instanceId, credentialIssuerIdentifier, credentialConfigurationId,
		...(metadata.length ? { metadata } : {}) };
}

/** The encrypted event log keeps all V4 extensions. Only this view reaches React and inventory callers. */
export function unlockedWallet(account: string, state: CurrentSchema.WalletState) {
	const entries = new Map<string, Credential | null>();
	const credentials = state.credentials.map(c => {
		const id = String(c.credentialId);
		entries.set(id, entries.has(id) ? null : c);
		return visibleCredential(c);
	});
	const view = {
		schemaVersion: state.schemaVersion, settings: state.settings, presentations: state.presentations, credentials,
		keypairs: state.keypairs.map(k => ({
			kid: k?.kid,
			keypair: { kid: k?.keypair?.kid, alg: k?.keypair?.alg, hasPrivateKey: !!k?.keypair?.privateKey },
		})),
		credentialIssuanceSessions: state.credentialIssuanceSessions.map(
			({ created, credentialIssuerIdentifier, credentialConfigurationId, credentialEndpoint }) => ({
				created, credentialIssuerIdentifier, credentialConfigurationId,
				credentialEndpoint: { transactionId: credentialEndpoint?.transactionId },
			}),
		),
	};
	return { account, state, view, entries };
}

export type UnlockedWallet = ReturnType<typeof unlockedWallet>;

/** Looking up availability never reads an opening. Only a selected, unique copy can supply it. */
export function proofAccess(current: () => UnlockedWallet | null) {
	function lookup(wallet: UnlockedWallet | null, id: string) {
		const entry = wallet?.entries.get(id);
		if (!entry || !Array.isArray(entry.metadata)) return;
		const aux = entry.metadata.filter(item => item?.type === 'auxiliary_data');
		if (aux.length === 1) return { entry, aux: aux[0] };
	}

	return {
		hasProofSeed: (id: string) => !!lookup(current(), id),
		async readProofSeed(account: string, id: string, signal: AbortSignal): Promise<Uint8Array> {
			const wallet = current();
			if (signal.aborted || !account || wallet?.account !== account) throw new Declined();
			const found = lookup(wallet, id);
			if (!found) throw new Declined();
			try {
				const { proofSeed } = await loadWalletCore();
				if (signal.aborted || current() !== wallet) throw new Declined();
				const { value } = found.aux;
				if (!Array.isArray(value)) throw new Declined();
				const bytes = proofSeed(found.entry.data, value as JsonValue[]);
				if (signal.aborted || current() !== wallet || bytes.length !== 16) {
					bytes.fill(0);
					throw new Declined();
				}
				return bytes;
			} catch {
				throw new Declined();
			}
		},
	};
}
