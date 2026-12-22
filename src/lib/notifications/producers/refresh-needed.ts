import { ReissueNotice } from '@/lib/openid-reissuance/resources';
import { NotificationSubjectKind, NotificationType } from '../resources';
import type { RefreshNeededNotification } from '../resources';

/**
 * Notices where the user has to reissue themselves. Offline has its own banner.
 */
const NEEDS_USER: ReadonlySet<ReissueNotice> = new Set([
	ReissueNotice.REISSUE_FAILED,
	ReissueNotice.NO_REFRESH_TOKEN,
	ReissueNotice.HARDWARE_BOUND,
]);

/**
 * The credentials the reissuer can't renew on its own.
 */
export function refreshNeededNotifications(
	notices: ReadonlyMap<number, ReissueNotice>,
): RefreshNeededNotification[] {
	return [...notices]
		.filter(([, reason]) => NEEDS_USER.has(reason))
		.map(([batchId, reason]) => ({
			id: `${NotificationType.REFRESH_NEEDED}:${batchId}`,
			type: NotificationType.REFRESH_NEEDED,
			computed: true,
			subject: {
				kind: NotificationSubjectKind.CREDENTIAL,
				id: String(batchId),
			},
			payload: { reason },
		}));
}
