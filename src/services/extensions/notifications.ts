import { NotificationSchema } from '@/lib/notifications/resources';
import type { Notification } from '@/lib/notifications/resources';
import { WalletStateExtension } from '@/services/WalletStateSchema';

/**
 * Parse an org.siros.notifications entry. The entry key is the notification id.
 * Anything malformed or of an unknown type is treated as no entry.
 */
export function parseNotificationEntry(id: string, value: string | undefined): Notification | undefined {
	if (!value) return undefined;

	try {
		return NotificationSchema.safeParse({ ...JSON.parse(value), id }).data;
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

/**
 * The extension entry that stores a new notification, e.g. for keystore.addCredentials.
 */
export function toNotificationEntry(notification: Notification): {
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
