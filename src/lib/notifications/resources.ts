import { z } from 'zod';
import { ClaimChangeSchema } from '@/lib/verifiable-credentials';
import type { ReissueNotice } from '@/lib/openid-reissuance/resources';

export enum NotificationType {
	/**
	 * Stored. Added on reissue when claims changed, or when they couldn't be compared.
	 * Action: review changes.
	 */
	CREDENTIAL_CHANGED = 'credential-changed',
	/**
	 * Stored. Token status check first sees revoked/suspended.
	 * Action: view.
	 *
	 * @todo produce from the token status check (VCR_19).
	 */
	CREDENTIAL_REVOKED = 'credential-revoked',
	/**
	 * Stored. Deferred issuance completed in the background.
	 * Action: view.
	 *
	 * @todo produce once deferred issuance exists.
	 */
	CREDENTIAL_ISSUED = 'credential-issued',
	/**
	 * Computed from the reissuer notices. Reissuer can't refresh on its own.
	 * Action: refresh.
	 */
	REFRESH_NEEDED = 'refresh-needed',
	/**
	 * Computed. Refresh due while offline.
	 * Action: connect.
	 *
	 * @todo produce from the reissuer notices (ISSU_46).
	 */
	REFRESH_OFFLINE = 'refresh-offline',
	/**
	 * Computed. Credential expires soon.
	 * Action: refresh.
	 *
	 * @todo produce once the expiry threshold exists (#72).
	 */
	CREDENTIAL_EXPIRING = 'credential-expiring',
}

enum NotificationSubjectKind {
	CREDENTIAL = 'credential',
}

namespace NotificationSubjectKind {
	export function schema(kind: NotificationSubjectKind) {
		switch (kind) {
			case NotificationSubjectKind.CREDENTIAL:
				return z.object({
					kind: z.literal(NotificationSubjectKind.CREDENTIAL),
					/**
					 * The credential's batchId.
					 */
					id: z.string()
				});
		}
	}
}

export { NotificationSubjectKind };

export type CredentialChangedNotification = z.infer<typeof CredentialChangedNotificationSchema>;
export const CredentialChangedNotificationSchema = notificationSchema(
	NotificationType.CREDENTIAL_CHANGED,
	NotificationSubjectKind.CREDENTIAL,
	z.union([
		z.object({
			changes: z.array(ClaimChangeSchema),
		}),
		z.object({
			/**
			 * A `DiffError`, or 'parse-failed'.
			 * Kept open so older clients still show new reasons.
			 */
			error: z.string(),
		}),
	]),
);

export type Notification = StoredNotification | ComputedNotification;

/**
 * Derived from current state, never stored. Can't be dismissed through the inbox.
 */
export type ComputedNotification = RefreshNeededNotification;

export type RefreshNeededNotification = {
	id: string;
	type: NotificationType.REFRESH_NEEDED;
	computed: true;
	subject: {
		kind: NotificationSubjectKind.CREDENTIAL;
		id: string;
	};
	payload: {
		reason: ReissueNotice;
	};
};

export type StoredNotification = z.infer<typeof StoredNotificationSchema>;
export const StoredNotificationSchema = z.discriminatedUnion('type', [
	CredentialChangedNotificationSchema,
]);

function notificationSchema<
	T extends NotificationType,
	K extends NotificationSubjectKind,
	P extends z.ZodType,
>(type: T, subjectKind: K, payload: P) {
	return z.object({
		id: z.string(),
		type: z.literal(type),
		createdAt: z.number().int(),
		subject: NotificationSubjectKind.schema(subjectKind),
		payload,
	});
}
