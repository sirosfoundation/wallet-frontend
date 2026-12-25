import { VerifiableCredentialFormat } from 'wallet-common';
import type { ParsingEngineI, OpenidCredentialIssuerMetadata } from 'wallet-common';
import { sirosTransactionMetadata } from '@sirosfoundation/siros-wallet-core/siros.js';
import type { OID4VCIFlowResult } from '@/lib/openid-flow/types/OID4VCITypes';
import { assertSameDataset } from './diff';
import {
	deriveHolderKidFromCredential,
	inferFormatFromCredential,
} from './utils';

type IssuedCredential = NonNullable<OID4VCIFlowResult['credentials']>[number];

/**
 * A batch holds one kind of credential, so each configuration gets its own.
 */
export function groupByConfiguration(
	credentials: IssuedCredential[],
	fallbackId: string,
): Map<string, IssuedCredential[]> {
	const batches = new Map<string, IssuedCredential[]>();
	for (const c of credentials) {
		const id = c.credentialConfigurationId ?? fallbackId;
		batches.set(id, [...(batches.get(id) ?? []), c]);
	}
	return batches;
}

/**
 * Validates a batch and builds its storage entries.
 */
export async function prepareBatch(
	batch: IssuedCredential[],
	{
		batchId,
		credentialIssuer,
		credentialConfigurationId,
		parsingEngine,
		issuerMetadata,
	}: {
		batchId: number;
		credentialIssuer: string;
		credentialConfigurationId: string;
		parsingEngine: ParsingEngineI;
		issuerMetadata?: OpenidCredentialIssuerMetadata;
	},
) {
	const formats = batch.map((c) =>
		c.format
			? (c.format as VerifiableCredentialFormat)
			: inferFormatFromCredential(c.credential),
	);
	const format = formats[0];
	if (formats.some((f) => f !== format)) {
		throw new Error(
			'Mixed credential formats in a single batch are not supported',
		);
	}

	const copies = await Promise.all(
		batch.map(async (c, idx) => {
			let kid = '';
			if (
				format === VerifiableCredentialFormat.VC_SDJWT ||
				format === VerifiableCredentialFormat.DC_SDJWT ||
				format === VerifiableCredentialFormat.MSO_MDOC
			) {
				kid = (await deriveHolderKidFromCredential(c.credential, format)) ?? '';
			}
			return {
				data: c.credential,
				format,
				kid,
				batchId,
				credentialIssuerIdentifier: credentialIssuer,
				credentialConfigurationId,
				instanceId: idx,
			};
		}),
	);

	const parsedCredentials = await Promise.all(
		copies.map(async ({ data }) => {
			const parseResult = await parsingEngine.parse({
				rawCredential: data,
				credentialIssuer: {
					credentialIssuerIdentifier: credentialIssuer,
					credentialConfigurationId,
				},
			});
			if (parseResult.success === false) {
				throw new Error(`Credential parsing failed: ${parseResult.error}`);
			}
			return parseResult.value;
		}),
	);

	assertSameDataset(
		parsedCredentials.map((parsedCredential) => ({ format, parsedCredential })),
	);

	const parsedCredential = parsedCredentials[0];
	const credentialsToStore = copies.map((copy, idx) => {
		const credential = parsedCredentials[idx].metadata.credential;
		const metadata = sirosTransactionMetadata({
			issuer_display: issuerMetadata?.display,
			configuration: issuerMetadata?.credential_configurations_supported?.[credentialConfigurationId]?.credential_metadata
				?? ('vct' in credential ? credential.configurationMetadata : credential.TypeMetadata),
			type_metadata: 'vct' in credential ? credential.TypeMetadata : undefined,
			response: batch[idx].credentialMetadata,
		});
		return { ...copy, ...(metadata.length && { metadata }) };
	});

	return {
		credentialsToStore,
		parsedCredential,
		warnings: parsedCredential.warnings ?? [],
	};
}
