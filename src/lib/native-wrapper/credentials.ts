import type { ExtendedVcEntity } from '@/context/CredentialsContext';
import type { CredentialRegistryEntry } from './types';
import { getCredentialType } from '../utils/getCredentialType';

/** Android discovers credential types before the wallet checks the requested claims. */
export async function prepareCredentialsForNativeWrapper(
	credentials: ExtendedVcEntity[],
	language: string,
	locales: string[],
): Promise<CredentialRegistryEntry[]> {
	const entries: CredentialRegistryEntry[] = [];

	for (const { batchId, parsedCredential } of credentials) {
		const type = getCredentialType(parsedCredential);
		if (!type) continue;
		const { credential, issuer } = parsedCredential.metadata;
		const id = String(batchId);
		// Android can relabel a stored picker entry while the wallet is locked.
		const titles: Record<string, string> = {};
		for (const locale of new Set([language, ...locales])) {
			titles[locale] = (await credential.name?.([locale, locale.split('-')[0], 'en'])) || type;
		}
		const display = {
			title: titles[language], titles,
			subtitle: getReadableIssuerName(issuer?.name) || null,
		};
		entries.push('doctype' in credential
			? { format: 'mdoc', id, docType: type, display }
			: { format: 'sd-jwt', id, verifiableCredentialType: type, display });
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
