import z from 'zod';
import { WorkerErrorCode, PrivateDataStoreErrorCode } from './types';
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
 * Binds the encrypted wallet data to its purpose and format, so another kind
 * of object can't be passed off as it.
 *
 * @todo: add the user, so one account's data can't be served to another. At
 * signup the data is encrypted before the userId exists, so we skip it for now.
 */
export const PRIVATE_DATA_AAD = new TextEncoder().encode(
	'urn:siros:wallet:private-data:v1'
);

export const SessionStateSchema = z.object({
	userId: z.string(),
	credentialId: z.instanceof(Uint8Array),
	keys: z.instanceof(Uint8Array),
	permit: z.instanceof(Uint8Array),
	permitHash: z.instanceof(Uint8Array)
});

/**
 * The user's wallet data as kept on this device. It survives logout, so it
 * can be opened offline.
 */
export type LocalData = z.infer<typeof LocalDataSchema>;
export const LocalDataSchema = z.object({
	container: z.instanceof(Uint8Array),
	etag: z.string().nullable(),
	/**
	 * Set when `container` has changes the server hasn't got yet.
	 */
	pendingUpload: z.boolean(),
	/**
	 * Offline changes that no passkey could open yet; merged at a later login.
	 */
	unsynced: z.array(z.instanceof(Uint8Array)),
});

export const ChainStepsSchema = z.array(z.instanceof(Uint8Array));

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
	return err instanceof WorkerClientError && err.code === 'cannot_decrypt';
}

export function isPermitExpired(err: unknown): boolean {
	return err instanceof WorkerClientError && err.code === 'permit_expired';
}
