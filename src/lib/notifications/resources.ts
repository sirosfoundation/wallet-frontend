import { z } from 'zod';

export enum NotificationType {
	CREDENTIAL_CHANGED = 'credential-changed',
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

/**
 * One changed claim. Large values (e.g. images) carry only the path.
 */
export type ClaimChange = z.infer<typeof ClaimChangeSchema>;
export const ClaimChangeSchema = z.object({
	path: z.array(z.union([z.string(), z.number(), z.null()])),
	before: z.json().optional(),
	after: z.json().optional(),
});

export type CredentialChangedNotification = z.infer<typeof CredentialChangedNotificationSchema>;
export const CredentialChangedNotificationSchema = notificationSchema(
	NotificationType.CREDENTIAL_CHANGED,
	NotificationSubjectKind.CREDENTIAL,
	z.object({
		changes: z.array(ClaimChangeSchema),
	}),
);

export type Notification = z.infer<typeof NotificationSchema>;
export const NotificationSchema = z.discriminatedUnion('type', [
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
