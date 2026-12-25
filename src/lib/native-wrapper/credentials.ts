import i18n from '@/i18n';
import type { ExtendedVcEntity } from '@/context/CredentialsContext';
import type { CredentialRegistryEntry } from './types';
import type { WalletCore } from '../wallet-core/WalletCore';

/** Register the shape of an eligible copy, even when the visible copy has already been used. */
export async function prepareCredentialsForNativeWrapper(
	credentials: ExtendedVcEntity[],
	language: string,
	locales: string[],
	core: WalletCore,
): Promise<CredentialRegistryEntry[]> {
	const entries: CredentialRegistryEntry[] = [];
	const cards = await core.picker();

	for (const copy of credentials) {
		const { batchId, parsedCredential } = copy;
		const card = copy.instances.map(i => cards.get(String(i.credentialId))).find(Boolean);
		if (!card) continue;
		const { type, ancestors, systems, ordinary, subtitles, claimLabels } = card;
		const { credential, issuer } = parsedCredential.metadata;
		const id = String(batchId);
		// Android can relabel a stored picker entry while the wallet is locked.
		const titles = { ...card.titles };
		for (const locale of new Set([language, ...locales])) {
			const fallback = i18n.t('pageCredentials.addCard.title', { lng: locale });
			titles[locale] ||= card.titles[locale.split('-')[0]] || card.titles[''] || (await credential.name?.([locale, locale.split('-')[0], 'en'], fallback)) || fallback;
		}
		for (const { path, display } of credential.TypeMetadata?.claims ?? []) {
			const key = JSON.stringify(path);
			if (!claimLabels[key]) continue;
			for (const { locale, label } of display ?? []) claimLabels[key][locale] ||= label;
		}
		const display = {
			title: titles[language], titles, claimLabels, subtitles,
			subtitle: getReadableIssuerName(issuer?.name) || null,
		};
		const shape = { systems, ordinary };
		entries.push('doctype' in credential
			? { format: 'mdoc', id, docType: type, shape, display }
			: { format: 'sd-jwt', id, verifiableCredentialType: type, ancestors, shape, display });
	}

	return entries;
}

/**
 * Extract a human-readable issuer name.
 */
function getReadableIssuerName(raw: string | undefined): string | undefined {
	if (!raw) return undefined;

	const attributes = raw.split(',').map((part) => part.trim());
	const findAttribute = (key: string) =>
		attributes
			.find((attr) => attr.toUpperCase().startsWith(`${key}=`))
			?.slice(key.length + 1)
			.trim();

	return findAttribute('O') || findAttribute('CN') || raw;
}
