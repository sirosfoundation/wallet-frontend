import z from 'zod';
import { WorkerErrorCode } from './types';

export const HEAD_HASH_KEY = 'head_hash_v1';
export const SESSION_STATE_KEY = 'session_state_v1';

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

