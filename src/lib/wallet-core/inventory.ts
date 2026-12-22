// Copyright 2026 SIROS Foundation. BSD 2-Clause License.
import type { InstanceStatus, LiveWallet, MatchDocuments, StoredCredential } from '@sirosfoundation/siros-wallet-core';
import type { InventorySource, ProofSupport } from '@sirosfoundation/siros-wallet-core/inventory.js';
import type { LocalStorageKeystore } from '@/services/LocalStorageKeystore';
import type { CurrentSchema } from '@/services/WalletStateSchema';
import { displayFields, inventoryView, publicMetadata, type InventoryView } from './view';

export type { ProofSupport };

type Keystore = Pick<LocalStorageKeystore, 'isOpen' | 'getUserHandleB64u' | 'getCalculatedWalletState' | 'getWalletSession'>;
type Credential = Omit<CurrentSchema.WalletStateCredential, 'metadata'>;
type Metadata = Pick<StoredCredential, 'type_metadata' | 'extends' | 'issuer_display' | 'configuration' | 'response'>;

export interface WalletCapabilities {
	locales?(): readonly string[];
	proofs?: ProofSupport;
	key?(credential: Credential): InstanceStatus | undefined;
	metadata?(credential: Credential): Metadata | undefined;
	documents?(): MatchDocuments;
	settings?(): LiveWallet['settings'];
}

function localKeys(keys: InventoryView['keypairs']) {
	const available = new Map<string, InventoryView['keypairs'][number]['keypair'] | undefined>();
	for (const { kid, keypair } of keys) {
		const usable = keypair?.kid === kid && keypair.hasPrivateKey && !available.has(kid);
		available.set(kid, usable ? keypair : undefined);
	}
	return available;
}

function localKey(kid: string, key?: InventoryView['keypairs'][number]['keypair']): InstanceStatus {
	if (!kid) return { status: 'unbound' };
	return key?.alg ? { status: 'signature', key_id: kid, algorithm: key.alg } : { status: 'key_unavailable' };
}

// inventoryView has already restricted each source to public fields. Preserve their
// provenance so Rust can apply display precedence independently for each locale.
function registration(c: Credential, entries: CurrentSchema.CredentialMetadataEntry[] = [], extra: Metadata = {}): StoredCredential {
	const fields = new Map<string, unknown>();
	for (const { type, value } of entries) {
		if (fields.has(type)) throw new Error('Ambiguous credential metadata');
		fields.set(type, value);
	}
	const source = (name: string) => {
		const value = fields.get('org.siros.issuance.' + name);
		return typeof value === 'string' ? value : undefined;
	};
	const display = [...fields].filter(([type]) => displayFields.has(type));
	return {
		id: String(c.credentialId), format: c.format, data: c.data, key_id: c.kid || undefined,
		type_metadata: extra.type_metadata, extends: extra.extends,
		issuer_display: extra.issuer_display ?? source('issuer_display'),
		configuration: extra.configuration ?? source('configuration'),
		response: extra.response ?? source('response') ?? (display.length ? publicMetadata(Object.fromEntries(display)) : undefined),
	};
}

/** Translate the live V4 account into public registrations and local capabilities. */
export function walletInventory(current: () => Keystore | null, host: WalletCapabilities = {}): InventorySource {
	const owner = current();
	const account = owner?.isOpen() && owner.getUserHandleB64u();
	const epoch = owner?.getWalletSession();
	if (!account || epoch == null) throw new Error('Wallet locked');

	function state() {
		const store = current();
		const live = store?.isOpen() && store.getWalletSession() === epoch &&
			store.getUserHandleB64u() === account && store.getCalculatedWalletState();
		if (!live) throw new Error('Wallet session ended');
		return live;
	}

	return {
		account, proofs: host.proofs, locales: host.locales, check: () => { state(); },
		read() {
			const { credentials, presentations, keypairs } = inventoryView(state());
			const keys = host.key ? undefined : localKeys(keypairs);
			const usage = new Map<number, number[]>();
			for (const { presentationId, usedCredentialIds } of presentations) {
				for (const id of new Set(usedCredentialIds)) {
					if (!usage.has(id)) usage.set(id, []);
					usage.get(id)!.push(presentationId);
				}
			}
			return {
				documents: host.documents?.(), settings: host.settings?.(),
				entries: credentials.map(({ metadata, ...copy }) => ({
					record: registration(copy, metadata, host.metadata?.(copy)),
					issuer: copy.credentialIssuerIdentifier,
					key: host.key ? host.key(copy) ?? { status: 'key_unavailable' } : localKey(copy.kid, keys?.get(copy.kid)),
					revision: [copy.batchId, copy.instanceId, copy.credentialConfigurationId,
						keys?.get(copy.kid)?.version ?? '', ...(usage.get(copy.credentialId) ?? [])],
				})),
			};
		},
	};
}
