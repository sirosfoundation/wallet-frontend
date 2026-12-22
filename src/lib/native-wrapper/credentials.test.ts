import { describe, it, expect, vi } from 'vitest';
import type { ExtendedVcEntity } from '@/context/CredentialsContext';
import { prepareCredentialsForNativeWrapper } from './credentials';

function makeCredential(
	credential: object,
	signedClaims: Record<string, unknown> = {},
	issuerName?: string,
	batchId = 42,
): ExtendedVcEntity {
	return {
		batchId,
		parsedCredential: {
			metadata: { credential, issuer: { name: issuerName } },
			signedClaims,
		},
	} as ExtendedVcEntity;
}

describe('prepareCredentialsForNativeWrapper', () => {
	it('returns an empty array for empty input', async () => {
		await expect(prepareCredentialsForNativeWrapper([])).resolves.toEqual([]);
	});

	it('preserves mdoc namespaces and localized labels without sending field values', async () => {
		const namespace = 'org.iso.18013.5.1';
		const credential = makeCredential({
			doctype: 'org.iso.18013.5.1.mDL',
			TypeMetadata: {
				claims: [{
					path: [namespace, 'age_over_18'],
					display: [{ locale: 'en-US', label: 'Over 18' }],
				}],
			},
		}, { [namespace]: { family_name: 'Doe', age_over_18: true } });

		const [entry] = await prepareCredentialsForNativeWrapper([credential]);

		expect(entry).toEqual({
			format: 'mdoc',
			id: '42',
			docType: 'org.iso.18013.5.1.mDL',
			display: { title: 'org.iso.18013.5.1.mDL', subtitle: null },
			fields: [
				{ namespace, identifier: 'family_name', value: null, display: { en: 'Family Name' } },
				{ namespace, identifier: 'age_over_18', value: null, display: { 'en-US': 'Over 18' } },
			],
		});
	});

	it('registers SD-JWT paths without reserved claims or claim values', async () => {
		const vct = 'https://example.com/id-card';
		const credential = makeCredential({
			vct,
			TypeMetadata: {
				claims: [{
					path: ['given_name'],
					display: [
						{ locale: 'en-US', label: 'First name' },
						{ locale: 'sv-SE', label: 'Förnamn' },
					],
				}],
			},
		}, {
			vct,
			iss: 'https://example.com',
			'vct#integrity': 'integrity',
			cnf: { jwk: 'holder' },
			_sd: ['digest'],
			given_name: 'Alice',
			address: { locality: 'Stockholm', _sd: ['digest'] },
			nationalities: ['SE'],
		});

		const [entry] = await prepareCredentialsForNativeWrapper([credential]);

		expect(entry).toEqual({
			format: 'sd-jwt',
			id: '42',
			verifiableCredentialType: vct,
			display: { title: vct, subtitle: null },
			claims: [
				{ path: 'given_name', value: null, display: { 'en-US': 'First name', 'sv-SE': 'Förnamn' } },
				{ path: 'address', value: null, display: {} },
				{ path: 'address.locality', value: null, display: {} },
				{ path: 'nationalities', value: null, display: {} },
			],
		});
	});

	it('uses localized names and derives a readable issuer from an X.500 DN', async () => {
		const name = vi.fn().mockResolvedValue('Localized Name');
		const credential = makeCredential(
			{ vct: 'urn:example:id', name },
			{},
			'C=SE, ST=Milky Way, L=Earth, O=SUNET, OU=vc Dev, CN=vc_dev_ca',
		);

		const [entry] = await prepareCredentialsForNativeWrapper([credential], ['sv-SE']);

		expect(name).toHaveBeenCalledWith(['sv-SE']);
		expect(entry.display).toEqual({ title: 'Localized Name', subtitle: 'Issued by SUNET' });
	});

	it('uses batch IDs and skips only unsupported formats or empty mdocs', async () => {
		const entries = await prepareCredentialsForNativeWrapper([
			makeCredential({ vct: 'urn:example:id' }, {}, 'Issuer', 1),
			makeCredential({ type: ['Unsupported'] }, {}, 'Issuer', 2),
			makeCredential({ doctype: 'doc.type' }, {}, 'Issuer', 3),
			makeCredential({ doctype: 'doc.type' }, { ns: { field: 'a' } }, 'Issuer', 4),
		]);

		expect(entries.map(e => e.id)).toEqual(['1', '4']);
		expect(entries.map(e => e.format)).toEqual(['sd-jwt', 'mdoc']);
	});
});
