import { jsonParseTaggedBinary, jsonStringifyTaggedBinary } from '@/lib/utils';
import { SESSION_STATE_KEY, SessionStateSchema } from './resources';
import { logger } from '@/logger';

export class PrivateDataSessionState {
	constructor(
		readonly userId: string,
		readonly credentialId: Uint8Array,
		readonly keys: Uint8Array,
		readonly permit: Uint8Array,
		readonly permitHash: Uint8Array,
	) {}

	public static fromStorage(storage: Storage) {
		const data = storage.getItem(SESSION_STATE_KEY);
		if (!data) return null;
		try {
			const json = jsonParseTaggedBinary(data);

			const parsed = SessionStateSchema.parse(json);
			return new PrivateDataSessionState(
				parsed.userId,
				parsed.credentialId,
				parsed.keys,
				parsed.permit,
				parsed.permitHash,
			);
		} catch {
			logger.warn('Failed to parse session state');
			return null;
		}
	}

	public write(storage: Storage) {
		storage.setItem(
			SESSION_STATE_KEY,
			jsonStringifyTaggedBinary({
				userId: this.userId,
				credentialId: this.credentialId,
				keys: this.keys,
				permit: this.permit,
				permitHash: this.permitHash,
			}),
		);
	}

	public static clear(storage: Storage) {
		storage.removeItem(SESSION_STATE_KEY);
	}
}
