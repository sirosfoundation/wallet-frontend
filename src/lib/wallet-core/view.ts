// Copyright 2026 SIROS Foundation. BSD 2-Clause License.
import type { CurrentSchema } from '@/services/WalletStateSchema';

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

function visibleCredential(c: Credential) {
	const { credentialId, format, data, kid, batchId, instanceId, credentialIssuerIdentifier, credentialConfigurationId } = c;
	const metadata = visibleMetadata(c.metadata);
	return { credentialId, format, data, kid, batchId, instanceId, credentialIssuerIdentifier, credentialConfigurationId,
		...(metadata.length ? { metadata } : {}) };
}

/** Only fields needed for matching and display may leave the wallet through inventory. */
export function inventoryView(state: CurrentSchema.WalletState) {
	return {
		credentials: state.credentials.map(visibleCredential),
		presentations: state.presentations.map(({ presentationId, usedCredentialIds }) =>
			({ presentationId, usedCredentialIds: [...usedCredentialIds] })),
		keypairs: state.keypairs.map(k => {
			const key = k?.keypair;
			const pub = key?.publicKey;
			const fields = [pub?.kty, pub?.crv, pub?.x, pub?.y, pub?.n, pub?.e];
			const version = JSON.stringify(fields.map(value => typeof value === 'string' ? value : null));
			return { kid: k?.kid, keypair: {
				kid: key?.kid, alg: key?.alg, hasPrivateKey: !!key?.privateKey?.d, version,
			} };
		}),
	};
}

export type InventoryView = ReturnType<typeof inventoryView>;
