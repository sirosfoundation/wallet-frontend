import React, { useContext } from 'react';

import SessionContext from '@/context/SessionContext';
import { useNotifications } from '@/hooks/useNotifications';
import { useSessionStorage } from '@/hooks/useStorage';
import { NotificationType } from '@/lib/notifications/resources';
import type { Notification } from '@/lib/notifications/resources';
import NotificationOfflineWarning from './NotificationOfflineWarning';
import CredentialChangedBanner from './banners/CredentialChangedBanner';
import RefreshNeededBanner from './banners/RefreshNeededBanner';

type BannerEntry = {
	/**
	 * What to remember once hidden. No keys means nothing to show.
	 */
	keys: string[];
	dismissible: boolean;
	render: (onClose: (() => void) | undefined) => React.ReactNode;
};

/**
 * Every banner on top of the page. Add new notification types here.
 */
export default function NotificationBanners(): React.ReactElement {
	const notifications = useNotifications();
	const { api } = useContext(SessionContext);
	const [hiddenKeys, setHiddenKeys] = api.useClearOnClearSession(
		useSessionStorage<string[]>('hidden_notification_banners', []),
	);

	const notHidden = <T extends Notification>(list: T[]) =>
		list.filter(n => !hiddenKeys.includes(n.id));

	const changed = notHidden(ofType(notifications, NotificationType.CREDENTIAL_CHANGED));
	const refreshNeeded = notHidden(ofType(notifications, NotificationType.REFRESH_NEEDED));

	const banners: BannerEntry[] = [
		{
			keys: ['offline'],
			dismissible: true,
			render: (onClose) => <NotificationOfflineWarning onClose={onClose} />,
		},
		{
			keys: changed.map(n => n.id),
			dismissible: true,
			render: (onClose) => <CredentialChangedBanner notifications={changed} onClose={onClose} />,
		},
		{
			keys: refreshNeeded.map(n => n.id),
			dismissible: true,
			render: (onClose) => <RefreshNeededBanner notifications={refreshNeeded} onClose={onClose} />,
		},
	];

	return (
		<>
			{banners
				.filter(({ keys }) => keys.length > 0 && !keys.every(key => hiddenKeys.includes(key)))
				.map(({ keys, dismissible, render }) => (
					<React.Fragment key={keys.join(' ')}>
						{render(dismissible
							? () => setHiddenKeys(hidden => [...hidden, ...keys])
							: undefined)}
					</React.Fragment>
				))}
		</>
	);
}

function ofType<T extends Notification['type']>(
	notifications: readonly Notification[],
	type: T,
): Extract<Notification, { type: T }>[] {
	return notifications.filter(
		(n): n is Extract<Notification, { type: T }> => n.type === type,
	);
}
