import { describe, expect, it } from 'vitest';
import { ReissueNotice } from '@/lib/openid-reissuance/resources';
import { NotificationSubjectKind, NotificationType } from '../resources';
import { refreshNeededNotifications } from './refresh-needed';

describe('refreshNeededNotifications', () => {
	it('returns one notification per credential the user has to reissue', () => {
		const notifications = refreshNeededNotifications(new Map([
			[1, ReissueNotice.REISSUE_FAILED],
			[2, ReissueNotice.NO_REFRESH_TOKEN],
			[3, ReissueNotice.HARDWARE_BOUND],
		]));

		expect(notifications.map((n) => n.subject.id)).toEqual(['1', '2', '3']);
	});

	it('leaves out offline notices, which have their own banner', () => {
		expect(refreshNeededNotifications(new Map([
			[1, ReissueNotice.OFFLINE],
		]))).toEqual([]);
	});

	it('returns nothing without notices', () => {
		expect(refreshNeededNotifications(new Map())).toEqual([]);
	});

	it('builds a computed notification for the credential', () => {
		expect(refreshNeededNotifications(new Map([
			[42, ReissueNotice.REISSUE_FAILED],
		]))).toEqual([
			{
				id: 'refresh-needed:42',
				type: NotificationType.REFRESH_NEEDED,
				computed: true,
				subject: { kind: NotificationSubjectKind.CREDENTIAL, id: '42' },
				payload: { reason: ReissueNotice.REISSUE_FAILED },
			},
		]);
	});

	it('gives the same id for the same credential every time', () => {
		const notices = new Map([[7, ReissueNotice.NO_REFRESH_TOKEN]]);

		expect(refreshNeededNotifications(notices)[0].id)
			.toBe(refreshNeededNotifications(notices)[0].id);
	});
});
