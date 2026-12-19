import {
	addAlterSettingsEvent,
	addDeleteCredentialEvent,
	addDeleteKeypairEvent,
	addDeletePresentationEvent,
	addNewCredentialEvent,
	addNewPresentationEvent,
	foldOldEventsIntoBaseState,
	mergeEventHistories,
	CurrentSchema,
} from '@/services/WalletStateSchema';
import { PRESERVE_PRESENTATION_HISTORY } from '@/config';
import {
	openPrivateData,
	parsePrivateData,
	PLACEHOLDER_JWE,
	serializePrivateData,
	toSessionCopy,
	type EncryptedContainer,
	type OnDecrypt,
	type OnEncrypt,
	type OnEncryptForSession,
} from '@/services/keystore';
import { isCannotDecrypt, PrivateDataError, type LocalData } from './resources';
import type {
	DecryptedContainer,
	DecryptedLocalData,
	IssuedCredential,
	OpenContainersOptions,
	MergedLocalData,
	PasskeyPrf,
	Presentation,
	PrivateDataAction,
} from './types';
import { jsonParseTaggedBinary } from '../utils';

// TODO: Remove with the move to Yrs, where the worker owns the document.

/**
 * Merges the server copy with the copies on this device, because either can
 * hold changes the other lacks. The result is encrypted again for this
 * session, so that it can be stored on this device.
 */
export async function openContainers({
	serverCopy,
	local,
	decrypt,
	encryptForSession,
}: OpenContainersOptions): Promise<MergedLocalData> {
	const server = serverCopy
		? await decryptContainer(serverCopy, decrypt)
		: null;
	const { decrypted, unsynced } = await decryptLocal(local, decrypt);

	const containers = server ? [server, ...decrypted] : decrypted;
	if (containers.length === 0) {
		throw new PrivateDataError(
			'cannot_decrypt',
			'No copy of the private data could be decrypted',
		);
	}

	const events = await mergeContainers(containers);
	const pendingUpload = needsUpload(events, server, local);

	const container = await encryptContainer(
		containers[0].container,
		events,
		encryptForSession,
	);

	return { events, container, pendingUpload, unsynced };
}

/**
 * Keeps copies that this passkey cannot decrypt, so that a later login can
 * still merge them.
 */
async function decryptLocal(
	local: LocalData | null,
	decrypt: OnDecrypt,
): Promise<DecryptedLocalData> {
	const containers = [
		local?.container ?? null,
		...(local?.unsynced ?? []),
	].filter((container) => container !== null);

	const decrypted: DecryptedContainer[] = [];
	const unsynced: Uint8Array[] = [];

	for (const container of containers) {
		try {
			decrypted.push(await decryptContainer(container, decrypt));
		} catch (error) {
			if (!isCannotDecrypt(error)) throw error;
			unsynced.push(container);
		}
	}

	return { decrypted, unsynced };
}

export async function decryptContainer(
	bytes: Uint8Array,
	decrypt: OnDecrypt,
): Promise<DecryptedContainer> {
	const container = await parsePrivateData(bytes);
	const [events] = await openPrivateData(container, decrypt);

	return { container, events };
}

export async function mergeContainers(
	containers: DecryptedContainer[],
): Promise<CurrentSchema.WalletStateContainer> {
	let merged = containers[0].events;

	for (const container of containers.slice(1)) {
		const result = await mergeEventHistories(merged, container.events);
		CurrentSchema.assertSupportedContainer(result);

		merged = result;
	}

	return merged;
}

/**
 * Compares event counts, because a merge only ever adds events.
 */
function needsUpload(
	events: CurrentSchema.WalletStateContainer,
	server: DecryptedContainer | null,
	local: LocalData | null,
): boolean {
	if (server) return events.events.length > server.events.events.length;
	if (local?.pendingUpload) return true;

	return false;
}

/**
 * Lists the passkey in `prfKeys` and adds a placeholder `jwe`, because the
 * backend checks ownership through that shape until it uses the chain.
 */
export async function encryptNewContainer(
	events: CurrentSchema.WalletStateContainer,
	passkey: PasskeyPrf,
	encrypt: OnEncrypt,
): Promise<Uint8Array> {
	const base: EncryptedContainer = {
		prfKeys: [{
			credentialId: passkey.credentialId,
			prfSalt: passkey.prfInput,
		}],
		jwe: PLACEHOLDER_JWE,
		ciphertext: new Uint8Array(),
	};

	return encryptContainer(base, events, encrypt);
}

export async function encryptContainer(
	base: EncryptedContainer,
	events: CurrentSchema.WalletStateContainer,
	encrypt: OnEncryptForSession,
): Promise<Uint8Array> {
	const container = await toSessionCopy(base, events, encrypt);

	return serializePrivateData(container);
}

export function parseContainer(
	bytes: Uint8Array,
): EncryptedContainer {
	return jsonParseTaggedBinary(new TextDecoder().decode(bytes));
}

/**
 * Folds old events into the base state first, so that the history does not
 * keep growing.
 */
export async function applyAction(
	events: CurrentSchema.WalletStateContainer,
	state: CurrentSchema.WalletState,
	action: PrivateDataAction,
): Promise<CurrentSchema.WalletStateContainer> {
	const folded = await foldOldEventsIntoBaseState(events);

	switch (action.type) {
		case 'store_credentials':
			return storeCredentials(folded, action.credentials);
		case 'delete_credential':
			return deleteCredential(folded, state, action.batchId);
		case 'record_presentation':
			return recordPresentation(folded, action.presentations);
		case 'change_settings':
			return addAlterSettingsEvent(folded, {
				...state.settings,
				...action.settings,
			});
	}
}

async function storeCredentials(
	events: CurrentSchema.WalletStateContainer,
	credentials: IssuedCredential[],
): Promise<CurrentSchema.WalletStateContainer> {
	let result = events;

	for (const credential of credentials) {
		result = await addNewCredentialEvent(
			result,
			credential.data,
			credential.format,
			credential.kid,
			credential.batchId,
			credential.credentialIssuerIdentifier,
			credential.credentialConfigurationId,
			credential.instanceId,
			credential.credentialId,
		);
	}

	return result;
}

/**
 * Also deletes the credentials' keypairs, and their presentations unless the
 * deployment keeps presentation history.
 */
async function deleteCredential(
	events: CurrentSchema.WalletStateContainer,
	state: CurrentSchema.WalletState,
	batchId: number,
): Promise<CurrentSchema.WalletStateContainer> {
	const credentials = state.credentials.filter(
		(credential) => credential.batchId === batchId,
	);
	const credentialIds = new Set(
		credentials.map((credential) => credential.credentialId),
	);

	let result = events;

	for (const credential of credentials) {
		result = await addDeleteCredentialEvent(result, credential.credentialId);

		if (credential.kid) {
			result = await addDeleteKeypairEvent(result, credential.kid);
		}
	}

	if (PRESERVE_PRESENTATION_HISTORY) return result;

	const presentations = state.presentations.filter((presentation) =>
		presentation.usedCredentialIds.some((id) => credentialIds.has(id)),
	);

	for (const presentation of presentations) {
		result = await addDeletePresentationEvent(
			result,
			presentation.presentationId,
		);
	}

	return result;
}

async function recordPresentation(
	events: CurrentSchema.WalletStateContainer,
	presentations: Presentation[],
): Promise<CurrentSchema.WalletStateContainer> {
	const timestampSeconds = Math.floor(Date.now() / 1000);

	let result = events;

	for (const presentation of presentations) {
		result = await addNewPresentationEvent(
			result,
			presentation.transactionId,
			presentation.data,
			presentation.usedCredentialIds,
			timestampSeconds,
			presentation.audience,
		);
	}

	return result;
}
