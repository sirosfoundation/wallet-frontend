import z from 'zod';
import { WorkerErrorCode, PrivateDataErrorCode, PrivateDataStoreErrorCode } from './types';
import { WorkerClientError } from '../utils/web-workers';


const KEY_PREFIX = 'private_data';

export const HEAD_HASH_KEY = `${KEY_PREFIX}_head_hash_v1`;
export const headHashKey = (userId: string) => `${HEAD_HASH_KEY}:${userId}`;
export const SESSION_STATE_KEY = `${KEY_PREFIX}_session_state_v1`;
export const USER_PASSKEYS_KEY = `${KEY_PREFIX}_user_passkeys_v1`;
export const userPasskeysKey = (userId: string) => `${USER_PASSKEYS_KEY}:${userId}`;
export const PENDING_UPLOAD_KEY = `${KEY_PREFIX}_pending_upload_v1`;
export const PERMIT_UPLOAD_PENDING_KEY = `${KEY_PREFIX}_permit_upload_pending_v1`;
export const pendingUploadKey = (userHandleB64u: string) => `${PENDING_UPLOAD_KEY}:${userHandleB64u}`;

/**
 * Binds the encrypted wallet data to its purpose, format and user, so that
 * another kind of object or another account's data can't be passed off as
 * it.
 */
export function privateDataAad(userId: string): Uint8Array {
	return new TextEncoder().encode(
		`urn:siros:wallet:private-data:v1:${userId}`,
	);
}

export const SessionStateSchema = z.object({
	userId: z.string(),
	credentialId: z.instanceof(Uint8Array),
	keys: z.instanceof(Uint8Array),
	permit: z.instanceof(Uint8Array),
	permitHash: z.instanceof(Uint8Array)
});

/**
 * The encrypted wallet data stored on this device. It is kept after logout,
 * so that the user can log in while offline.
 */
export type LocalData = z.infer<typeof LocalDataSchema>;

/**
 * Not `z.instanceof`, because it narrows to `Uint8Array<ArrayBuffer>`.
 */
const bytes = z.custom<Uint8Array>((value) => value instanceof Uint8Array);

export const LocalDataSchema = z.object({
	container: bytes,
	etag: z.string().nullable(),
	/**
	 * True when `container` holds changes that are not yet on the server. It
	 * is stored in the same record, so that the flag and the container cannot
	 * get out of step.
	 */
	pendingUpload: z.boolean(),
	/**
	 * Offline changes that could not be decrypted at the last login. They are
	 * kept, so that a later login can still merge them.
	 */
	unsynced: z.array(bytes),
});

export const ChainDataSchema = z.object({
	steps: z.array(bytes),
	passkeyRecords: z.array(bytes),
});

export type ChainData = z.infer<typeof ChainDataSchema>;

export const ServerChainSchema = z.object({
	steps: z.array(z.string()),
	passkey_records: z.array(z.string()),
});

/**
 * Only `ciphertext` is read, so that containers from before the `userId`
 * check still open.
 *
 * @todo Remove with the move to Yrs.
 */
export const EncryptedContainerSchema = z.object({
	ciphertext: bytes,
});

/**
 * The backend sends the server copy as tagged binary JSON.
 *
 * @todo Remove with the move to bundles and snapshots.
 */
export const ServerPrivateDataSchema = z.object({
	privateData: z.object({ $b64u: z.string() }),
});

export class WorkerError extends Error {
	constructor(
		public readonly code: WorkerErrorCode,
		public readonly message: string,
	) {
		super(message);
		this.code = code;
	}
}
export class PrivateDataNetworkError extends Error {}

export class PrivateDataError extends Error {
	constructor(
		public readonly code: PrivateDataErrorCode,
		message: string,
		options?: ErrorOptions,
	) {
		super(message, options);
	}
}

export class PrivateDataStoreError extends Error {
	constructor(
		public readonly code: PrivateDataStoreErrorCode,
		message: string,
		options?: ErrorOptions,
	) {
		super(message, options);
	}
}


/**
 * True when the data was not encrypted for this session or its passkey, which
 * logging in again fixes. Worker crashes and timeouts are not this.
 */
export function isCannotDecrypt(err: unknown): boolean {
	if (err instanceof PrivateDataError) return err.code === 'cannot_decrypt';

	return err instanceof WorkerClientError && err.code === 'cannot_decrypt';
}

export function isPermitExpired(err: unknown): boolean {
	return err instanceof WorkerClientError && err.code === 'permit_expired';
}
