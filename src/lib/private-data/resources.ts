import z from 'zod';
import { WorkerErrorCode } from './types';
import { WorkerClientError } from '../utils/web-workers';


const KEY_PREFIX = 'private_data';

export const HEAD_HASH_KEY = `${KEY_PREFIX}_head_hash_v1`;
export const headHashKey = (userId: string) => `${HEAD_HASH_KEY}:${userId}`;
export const SESSION_STATE_KEY = `${KEY_PREFIX}_session_state_v1`;
export const USER_PASSKEYS_KEY = `${KEY_PREFIX}_user_passkeys_v1`;
export const userPasskeysKey = (userId: string) => `${USER_PASSKEYS_KEY}:${userId}`;

export const SessionStateSchema = z.object({
	userId: z.string(),
	credentialId: z.instanceof(Uint8Array),
	keys: z.instanceof(Uint8Array),
	permit: z.instanceof(Uint8Array),
	permitHash: z.instanceof(Uint8Array)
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


/**
 * True when the data was not encrypted for this session or its passkey, which
 * logging in again fixes. Worker crashes and timeouts are not this.
 */
export function isCannotDecrypt(err: unknown): boolean {
	return err instanceof WorkerClientError && err.code === 'cannot_decrypt';
}
