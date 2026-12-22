import type { ParsingEngineI, VerifiableCredentialFormat } from 'wallet-common';
import type { DiffInput } from '@/lib/verifiable-credentials';
import { diffCredentials } from '@/lib/verifiable-credentials/diff';
import type { CurrentSchema } from '@/services/WalletStateSchema';
import { NotificationSubjectKind, NotificationType } from '../resources';
import type { CredentialChangedNotification } from '../resources';

/**
 * Tells the user what a reissue changed. Undefined when nothing did.
 */
export async function credentialChangedNotification({
	oldCredential,
	newBatchId,
	newCredential,
	parsingEngine,
}: {
	oldCredential: CurrentSchema.WalletStateCredential | undefined;
	newBatchId: number;
	newCredential: DiffInput;
	parsingEngine: ParsingEngineI;
}): Promise<CredentialChangedNotification | undefined> {
	const payload = await credentialChangedPayload(
		oldCredential,
		newCredential,
		parsingEngine,
	);
	if (!payload) return undefined;

	return {
		id: crypto.randomUUID(),
		type: NotificationType.CREDENTIAL_CHANGED,
		createdAt: Math.floor(Date.now() / 1000),
		subject: {
			kind: NotificationSubjectKind.CREDENTIAL,
			id: String(newBatchId),
		},
		payload,
	};
}

/**
 * Diffs the stored credential against its replacement. Undefined when nothing changed.
 */
async function credentialChangedPayload(
	oldCredential: CurrentSchema.WalletStateCredential | undefined,
	newCredential: DiffInput,
	parsingEngine: ParsingEngineI,
): Promise<CredentialChangedNotification['payload'] | undefined> {
	if (!oldCredential) return { error: 'parse-failed' };

	const parseResult = await parsingEngine.parse({
		rawCredential: oldCredential.data,
		credentialIssuer: {
			credentialIssuerIdentifier: oldCredential.credentialIssuerIdentifier,
			credentialConfigurationId: oldCredential.credentialConfigurationId,
		},
	});
	if (parseResult.success === false) return { error: 'parse-failed' };

	const result = diffCredentials(
		{
			format: oldCredential.format as VerifiableCredentialFormat,
			parsedCredential: parseResult.value,
		},
		newCredential,
	);
	if (result.ok === false) return { error: result.error };

	return result.value.length > 0 ? { changes: result.value } : undefined;
}
