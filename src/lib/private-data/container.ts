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
import {
	createDidFromJwk,
	openPrivateData,
	parsePrivateData,
	PLACEHOLDER_JWE,
	serializePrivateData,
	toSessionCopy,
	type CredentialKeyPair,
	type EncryptedContainer,
	type OnDecrypt,
	type OnEncrypt,
	type OnEncryptForSession,
} from '@/services/keystore';
import {
	isCannotDecrypt,
	PrivateDataError,
	PrivateDataNetworkError,
	type LocalData,
} from './resources';
import type {
	DecryptedContainer,
	DecryptedLocalData,
	IssuedCredential,
	OpenContainersOptions,
	MergedLocalData,
	PasskeyPrf,
	Presentation,
	PrivateDataAction,
	TrustedPasskey,
	UploadContainersOptions,
	UploadedLocalData,
} from './types';
import { jsonParseTaggedBinary } from '../utils';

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
	{ apiClient, encrypt }: UploadContainersOptions,
	local: LocalData,
	events: CurrentSchema.WalletStateContainer,
): Promise<UploadedLocalData | null> {
	const serverCopy = await encryptContainer(
		parseContainer(local.container),
		events,
		encrypt,
	);

	const result = await apiClient.updatePrivateData(serverCopy, local.etag);
	if (!result.ok) return null;

	return {
		events,
		local: { ...local, etag: result.value, pendingUpload: false },
	};
}

async function mergeServerCopy({
	apiClient,
	local,
	decrypt,
	encryptForSession,
}: UploadContainersOptions): Promise<UploadedLocalData> {
	const server = await apiClient.getPrivateData();

	const merged = await openContainers({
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

/**
 * Lists the trusted passkeys in `prfKeys`, because the backend checks
 * ownership through it, and encrypts again, so that a new passkey can open
 * the data.
 */
export async function encryptForPasskeys(
	bytes: Uint8Array,
	events: CurrentSchema.WalletStateContainer,
	passkeys: TrustedPasskey[],
	encrypt: OnEncryptForSession,
): Promise<Uint8Array> {
	const base: EncryptedContainer = {
		...parseContainer(bytes),
		prfKeys: passkeys.map(({ credentialId, prfInput }) => ({
			credentialId,
			prfSalt: prfInput,
		})),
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
