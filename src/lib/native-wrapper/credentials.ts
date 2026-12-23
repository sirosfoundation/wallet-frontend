import type { ExtendedVcEntity } from '@/context/CredentialsContext';
import type { CredentialRegistryEntry, MdocField, SdJwtClaim } from './types';
import { getCredentialType } from '../utils/getCredentialType';

const REGISTRY_RESERVED_CLAIMS = new Set([
	'iss',
	'iat',
	'exp',
	'nbf',
	'vct',
	'cnf',
	'jti',
	'status',
	'arf',
	'vct#integrity',
	'trust_anchor',
]);

type Labels = Map<string, Record<string, string>>;

/** Project the wallet's parsed credentials into the legacy Android picker. */
export async function prepareCredentialsForNativeWrapper(
	credentials: ExtendedVcEntity[],
	language: string,
	locales: string[],
): Promise<CredentialRegistryEntry[]> {
	const entries: CredentialRegistryEntry[] = [];

	for (const { batchId, parsedCredential } of credentials) {
		const type = getCredentialType(parsedCredential);
		if (!type) continue;
		const { metadata: { credential, issuer }, signedClaims } = parsedCredential;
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
		const labels: Labels = new Map();
		for (const claim of credential.TypeMetadata?.claims ?? []) {
			if (!claim.display?.length) continue;
			labels.set(claim.path.join('.'), Object.fromEntries(
				claim.display.map(({ locale, label }) => [locale, label]),
			));
		}

		if ('doctype' in credential) {
			const fields = mdocFields(signedClaims, labels);
			if (fields.length) entries.push({ format: 'mdoc', id, docType: type, fields, display });
		} else {
			const claims = sdJwtClaims(signedClaims, labels);
			entries.push({ format: 'sd-jwt', id, verifiableCredentialType: type, claims, display });
		}
	}

	return entries;
}

function mdocFields(namespaces: Record<string, unknown>, labels: Labels): MdocField[] {
	const fields: MdocField[] = [];
	for (const [namespace, elements] of Object.entries(namespaces)) {
		if (!elements || typeof elements !== 'object' || Array.isArray(elements)) continue;
		for (const identifier of Object.keys(elements)) {
			const display = labels.get(`${namespace}.${identifier}`) ?? {
				en: humanReadableClaimFromPath(identifier),
			};
			fields.push({ namespace, identifier, value: null, display });
		}
	}
	return fields;
}

function sdJwtClaims(signedClaims: object, labels: Labels, prefix = ''): SdJwtClaim[] {
	const claims: SdJwtClaim[] = [];
	for (const [key, value] of Object.entries(signedClaims)) {
		if (key.startsWith('_') || (!prefix && REGISTRY_RESERVED_CLAIMS.has(key))) continue;
		const path = prefix + key;
		claims.push({ path, value: null, display: labels.get(path) ?? {} });
		if (value && typeof value === 'object' && !Array.isArray(value)) {
			claims.push(...sdJwtClaims(value, labels, `${path}.`));
		}
	}
	return claims;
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

function humanReadableClaimFromPath(path: string): string {
	const parts = path.split('.');
	const lastPart = parts.at(-1) ?? path;
	return lastPart.replaceAll('_', ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}
