import { describe, expect, it } from 'vitest';
import type { ClaimMetadataEntry } from 'wallet-common';
import { claimLabel } from './claims';

describe('claimLabel', () => {
	it('uses the label for the language', () => {
		const claims = [
			claim(['given_name'], { en: 'Given name', sv: 'Förnamn' }),
		];

		expect(claimLabel(['given_name'], claims, 'sv')).toBe('Förnamn');
	});

	it('matches regional locales by their language', () => {
		const claims = [
			claim(['given_name'], { 'en-US': 'Given name', 'sv-SE': 'Förnamn' }),
		];

		expect(claimLabel(['given_name'], claims, 'sv')).toBe('Förnamn');
		expect(claimLabel(['given_name'], claims, 'en-GB')).toBe('Given name');
	});

	it('falls back to the first label without one for the language', () => {
		const claims = [claim(['given_name'], { en: 'Given name' })];

		expect(claimLabel(['given_name'], claims, 'fi')).toBe('Given name');
	});

	it('returns the raw path when no level has a label', () => {
		expect(claimLabel(['address', 'street_address'], [], 'en'))
			.toBe('address > street_address');
	});

	it('includes the label of every labelled level', () => {
		const claims = [
			claim(['address'], { en: 'Address' }),
			claim(['address', 'street_address'], { en: 'Street' }),
		];

		expect(claimLabel(['address', 'street_address'], claims, 'en'))
			.toBe('Address > Street');
	});

	it('leaves out unlabelled parent levels, like an mdoc namespace', () => {
		const claims = [
			claim(['eu.europa.ec.eudi.pid.1', 'family_name'], { en: 'Family name' }),
		];

		expect(claimLabel(['eu.europa.ec.eudi.pid.1', 'family_name'], claims, 'en'))
			.toBe('Family name');
	});

	it('shows the raw key of an unlabelled claim under a labelled parent', () => {
		const claims = [claim(['address'], { en: 'Address' })];

		expect(claimLabel(['address', 'street_address'], claims, 'en'))
			.toBe('Address > street_address');
	});

	it('shows list positions counting from 1', () => {
		const claims = [
			claim(['places'], { en: 'Places' }),
			claim(['places', null, 'city'], { en: 'City' }),
		];

		expect(claimLabel(['places', 1, 'city'], claims, 'en'))
			.toBe('Places > 2 > City');
	});

	it('puts the label of a list item before its position', () => {
		const claims = [
			claim(['places'], { en: 'Places' }),
			claim(['places', null], { en: 'Place' }),
			claim(['places', null, 'city'], { en: 'City' }),
		];

		expect(claimLabel(['places', 0, 'city'], claims, 'en'))
			.toBe('Places > Place 1 > City');
	});

	it('does not match metadata for a longer or shorter path', () => {
		const claims = [claim(['address', 'street_address'], { en: 'Street' })];

		expect(claimLabel(['address'], claims, 'en')).toBe('address');
	});
});

function claim(
	path: (string | number | null)[],
	labels: Record<string, string>,
): ClaimMetadataEntry {
	return {
		path,
		display: Object.entries(labels).map(([locale, label]) => ({ locale, label })),
	} as ClaimMetadataEntry;
}
