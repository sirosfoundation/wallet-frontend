import { StoredNotificationSchema } from '@/lib/notifications/resources';
import type { StoredNotification } from '@/lib/notifications/resources';
import { WalletStateExtension } from '@/services/WalletStateSchema';

/**
 * Parse an org.siros.notifications entry. The entry key is the notification id.
 * Anything malformed or of an unknown type is treated as no entry.
 */
export function parseNotificationEntry(
	id: string,
	value: string | undefined,
): StoredNotification | undefined {
	if (!value) return undefined;

	try {
		return StoredNotificationSchema.safeParse({ ...JSON.parse(value), id })
			.data;
	} catch {
		return undefined;
	}
}

/**
 * Serialize an entry into the stored value.
 */
export function serializeNotificationEntry(entry: StoredNotification): string {
	return JSON.stringify(entry);
}

/**
 * The extension entry that stores a new notification, e.g. for
 * privateData.storeIssuedCredentials.
 */
export function toNotificationEntry(notification: StoredNotification): {
	namespace: string;
	key: string;
	value: string;
} {
	return {
		namespace: WalletStateExtension.NOTIFICATIONS,
		key: notification.id,
		value: serializeNotificationEntry(notification),
	};
}
