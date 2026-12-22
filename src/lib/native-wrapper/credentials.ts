import type { ExtendedVcEntity } from '@/context/CredentialsContext';
import type { CredentialRegistryEntry, MdocField, SdJwtClaim } from './types';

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
	preferredLangs: string[] = ['en-US'],
): Promise<CredentialRegistryEntry[]> {
	const entries: CredentialRegistryEntry[] = [];

	for (const { batchId, parsedCredential } of credentials) {
		const { metadata, signedClaims } = parsedCredential;
		const { credential } = metadata;
		if (!('doctype' in credential || 'vct' in credential)) continue;

		const type = 'doctype' in credential ? credential.doctype : credential.vct;
		if (!type) continue;
		const id = String(batchId);
		const issuerName = getReadableIssuerName(metadata.issuer?.name);
		const display = {
			title: (await credential.name?.(preferredLangs)) || type,
			subtitle: issuerName ? `Issued by ${issuerName}` : null,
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
			if (fields.length) {
				entries.push({ format: 'mdoc', id, docType: type, fields, display });
			}
		} else {
			entries.push({
				format: 'sd-jwt',
				id,
				verifiableCredentialType: type,
				claims: sdJwtClaims(signedClaims, labels),
				display,
			});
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
