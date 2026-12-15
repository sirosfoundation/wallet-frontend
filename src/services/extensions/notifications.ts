import { NotificationSchema } from '@/lib/notifications/resources';
import type { Notification } from '@/lib/notifications/resources';

/**
 * Parse an org.siros.notifications entry value (not in privatedata-spec yet).
 * Anything malformed or of an unknown type is treated as no entry.
 */
export function parseNotificationEntry(value: string | undefined): Notification | undefined {
	if (!value) return undefined;

	try {
		return NotificationSchema.safeParse(JSON.parse(value)).data;
	} catch {
		return undefined;
	}
}

/**
 * Serialize an entry into the stored value.
 */
export function serializeNotificationEntry(entry: Notification): string {
	return JSON.stringify(entry);
}
