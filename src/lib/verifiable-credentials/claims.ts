import type { ClaimMetadataEntry } from 'wallet-common';
import type { ClaimPath } from './types';

/**
 * The issuer's labels for each level of a claim path, e.g. "Address > Street".
 * Without any labels, the raw path.
 */
export function claimLabel(
	path: ClaimPath,
	claims: ClaimMetadataEntry[],
	language: string,
): string {
	const labels = path.map((_, i) =>
		levelLabel(path.slice(0, i + 1), claims, language),
	);

	if (labels.every((label) => label === undefined)) {
		return path.filter((segment) => segment !== null).join(' > ');
	}

	// Unlabelled levels (e.g. an mdoc namespace) are left out, except list positions and the claim itself.
	return path
		.flatMap((segment, i) => {
			const label = labels[i];
			if (typeof segment === 'number') {
				return [label ? `${label} ${segment + 1}` : String(segment + 1)];
			}
			if (label) return [label];
			if (i === path.length - 1) return [String(segment)];
			return [];
		})
		.join(' > ');
}

function levelLabel(
	path: ClaimPath,
	claims: ClaimMetadataEntry[],
	language: string,
): string | undefined {
	const claim = claims.find(
		(c) =>
			c.path.length === path.length &&
			c.path.every((segment, i) => segment === null || segment === path[i]),
	);

	return (
		claim?.display?.find(
			(d) => baseLanguage(d.locale) === baseLanguage(language),
		)?.label ?? claim?.display?.[0]?.label
	);
}

function baseLanguage(locale: string): string {
	return locale.split('-')[0];
}
