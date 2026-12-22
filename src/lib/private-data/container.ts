import {
	addAlterSettingsEvent,
	addDeleteCredentialEvent,
	addDeleteKeypairEvent,
	addDeletePresentationEvent,
	addNewCredentialEvent,
	addNewKeypairEvent,
	addNewPresentationEvent,
	foldOldEventsIntoBaseState,
	mergeEventHistories,
	CurrentSchema,
} from '@/services/WalletStateSchema';
import { DID_KEY_VERSION, PRESERVE_PRESENTATION_HISTORY } from '@/config';
import type {
	ExportedWscdContainer,
	WscdContainer,
} from '@/lib/wscd-manager';
import type { CredentialKeyPair } from '@/services/WalletStateSchemaCommon';
import { createDidFromJwk } from '@/lib/utils/did';
import {
	EncryptedContainerSchema,
	isCannotDecrypt,
	PrivateDataError,
	PrivateDataNetworkError,
	type LocalData,
} from './resources';
import type {
	DecryptedLocalData,
	EncryptedContainer,
	IssuedCredential,
	OnDecrypt,
	OnEncryptForSession,
	OpenContainersOptions,
	MergedLocalData,
	Presentation,
	PrivateDataAction,
	UploadContainersOptions,
	UploadedLocalData,
} from './types';
import { jsonParseTaggedBinary, jsonStringifyTaggedBinary } from '../utils';
import { logger } from '@/logger';

// TODO: Remove with the move to Yrs, where the worker owns the document.

/**
 * Never overwrites the server copy: on a conflict it merges the server copy
 * first and tries once more, so that two devices that keep writing do not
 * retry forever. While offline it returns the data unchanged, still pending.
 */
export async function uploadContainers(
	options: UploadContainersOptions,
): Promise<UploadedLocalData> {
	const { local, events } = options;

	try {
		// Without an etag the backend would overwrite without checking, so
		// the server copy is merged first, which also gets its etag.
		const uploaded = local.etag === null
			? null
			: await uploadOnce(options, local, events);
		if (uploaded) return uploaded;

		const merged = await mergeServerCopy(options);
		if (!merged.local.pendingUpload) return merged;

		// Without a server copy there is no etag to upload against, so the
		// change stays pending.
		if (merged.local.etag === null) {
			logger.warn('No server copy of the private data to upload against');
			return merged;
		}

		return await uploadOnce(options, merged.local, merged.events) ?? merged;
	} catch (error) {
		if (error instanceof PrivateDataNetworkError) return { local, events };
		throw error;
	}
}

/**
 * Encrypts again with `encrypt`, because the local container is only for
 * this session, and other devices must be able to read the server copy.
 * Returns `null` on a conflict.
 */
async function uploadOnce(
	{ userId, apiClient, encrypt }: UploadContainersOptions,
	local: LocalData,
	events: CurrentSchema.WalletStateContainer,
): Promise<UploadedLocalData | null> {
	const serverCopy = await encryptContainer(userId, events, encrypt);

	const result = await apiClient.updatePrivateData(serverCopy, local.etag);
	if (!result.ok) return null;

	return {
		events,
		local: { ...local, etag: result.value, pendingUpload: false },
	};
}

async function mergeServerCopy({
	userId,
	apiClient,
	local,
	decrypt,
	encryptForSession,
}: UploadContainersOptions): Promise<UploadedLocalData> {
	const server = await apiClient.getPrivateData();

	const merged = await openContainers({
		userId,
		serverCopy: server?.data ?? null,
		local,
		decrypt,
		encryptForSession,
	});

	return {
		events: merged.events,
		local: {
			container: merged.container,
			etag: server?.etag ?? null,
			pendingUpload: merged.pendingUpload,
			unsynced: merged.unsynced,
		},
	};
}

/**
 * Merges the server copy with the copies on this device, because either can
 * hold changes the other lacks. The result is encrypted again for this
 * session, so that it can be stored on this device.
 */
export async function openContainers({
	userId,
	serverCopy,
	local,
	decrypt,
	encryptForSession,
}: OpenContainersOptions): Promise<MergedLocalData> {
	const server = serverCopy
		? await decryptContainer(serverCopy, decrypt)
		: null;
	const { decrypted, unsynced } = await decryptLocal(
		localCopiesToMerge(local, server !== null),
		decrypt,
	);

	const containers = server ? [server, ...decrypted] : decrypted;
	if (containers.length === 0) {
		throw new PrivateDataError(
			'cannot_decrypt',
			'No copy of the private data could be decrypted',
		);
	}

	const events = await mergeContainers(containers);
	const pendingUpload = needsUpload(events, server, local);

	const container = await encryptContainer(userId, events, encryptForSession);

	return { events, container, pendingUpload, unsynced };
}

/**
 * A local copy without pending changes holds nothing that the server copy
 * lacks, and may be too old to share any history with it.
 */
function localCopiesToMerge(
	local: LocalData | null,
	hasServerCopy: boolean,
): Uint8Array[] {
	if (!local) return [];
	if (hasServerCopy && !local.pendingUpload) return local.unsynced;

	return [local.container, ...local.unsynced];
}

/**
 * Keeps copies that this passkey cannot decrypt, so that a later login can
 * still merge them.
 */
async function decryptLocal(
	containers: Uint8Array[],
	decrypt: OnDecrypt,
): Promise<DecryptedLocalData> {
	const decrypted: CurrentSchema.WalletStateContainer[] = [];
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
): Promise<CurrentSchema.WalletStateContainer> {
	const { ciphertext } = EncryptedContainerSchema.parse(
		jsonParseTaggedBinary(new TextDecoder().decode(bytes)),
	);

	const events = jsonParseTaggedBinary(
		new TextDecoder().decode(await decrypt(ciphertext)),
	);
	CurrentSchema.assertSupportedContainer(events);

	return migrateV4Container(events);
}

/**
 * Relabels v3 base states as the current version, because the two are
 * compatible.
 */
function migrateV4Container(
	events: CurrentSchema.WalletStateContainer,
): CurrentSchema.WalletStateContainer {
	return {
		...events,
		S: {
			...events.S,
			schemaVersion:
				// v1/v2 base states keep their version until folded,
				// relabelling crashes on pending v1/v2 events.
				events.S.schemaVersion === 3
					? CurrentSchema.SCHEMA_VERSION
					: events.S.schemaVersion,
			credentials: events.S.credentials.map(
				CurrentSchema.withoutEmptyMetadata,
			),
		},
	};
}

export async function mergeContainers(
	containers: CurrentSchema.WalletStateContainer[],
): Promise<CurrentSchema.WalletStateContainer> {
	let merged = containers[0];

	for (const container of containers.slice(1)) {
		const result = await mergeEventHistories(merged, container);
		CurrentSchema.assertSupportedContainer(result);

		merged = result;
	}

	return merged;
}

/**
 * Compares event IDs and the newest event, because a merge can both add
 * events that sort before the server's newest one, and drop events, like an
 * older settings change. A pending flag covers changes that keep the events,
 * like a new set of passkeys.
 */
function needsUpload(
	events: CurrentSchema.WalletStateContainer,
	server: CurrentSchema.WalletStateContainer | null,
	local: LocalData | null,
): boolean {
	if (local?.pendingUpload) return true;
	if (!server) return false;

	const serverEventIds = new Set(server.events.map((event) => event.eventId));
	const hasNewEvents = events.events.some(
		(event) => !serverEventIds.has(event.eventId),
	);

	return hasNewEvents || headOf(events) !== headOf(server);
}

/**
 * `lastEventHash` is the hash before the events, so it stays the same
 * through a merge. The newest event's parent hash covers the chain before it.
 */
function headOf(events: CurrentSchema.WalletStateContainer): string {
	const newest = events.events.at(-1);
	if (!newest) return events.lastEventHash;

	return `${newest.eventId}:${newest.parentHash}`;
}

/**
 * Labels the data with the user, because the backend refuses data that is
 * labelled with another user.
 */
export async function encryptContainer(
	userId: string,
	events: CurrentSchema.WalletStateContainer,
	encrypt: OnEncryptForSession,
): Promise<Uint8Array> {
	const plaintext = new TextEncoder().encode(
		jsonStringifyTaggedBinary(events),
	);

	const container: EncryptedContainer = {
		userId,
		ciphertext: await encrypt(plaintext),
	};

	return new TextEncoder().encode(jsonStringifyTaggedBinary(container));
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
		case 'import_from_wscd_container':
			return importFromWscdContainer(folded, state, action.container);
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

/**
 * Skips keys that are already stored, so that importing twice does not add
 * duplicate keypairs.
 */
async function importFromWscdContainer(
	events: CurrentSchema.WalletStateContainer,
	state: CurrentSchema.WalletState,
	container: ExportedWscdContainer,
): Promise<CurrentSchema.WalletStateContainer> {
	const existing = new Set(state.keypairs.map((keypair) => keypair.kid));

	let result = events;

	for (const { kid, algorithm, d, publicKey } of container.keys) {
		if (existing.has(kid)) continue;

		const keypair: CredentialKeyPair = {
			kid,
			did: await createDidFromJwk(publicKey, DID_KEY_VERSION),
			alg: algorithm,
			publicKey,
			// The full JWK, not only `d`.
			privateKey: { ...publicKey, d },
		};

		result = await addNewKeypairEvent(result, kid, keypair);
	}

	return result;
}

export function exportToWscdContainer(
	keypairs: readonly CurrentSchema.WalletStateKeypair[],
): WscdContainer {
	const keys = keypairs
		.filter((keypair) => keypair?.keypair?.privateKey?.d)
		.map(({ kid, keypair }) => ({
			kid,
			algorithm: keypair.alg,
			d: keypair.privateKey.d,
			// Private data does not keep when a key was created.
			created_at: 0,
		}));

	return { keys, lifecycle: {} };
}
