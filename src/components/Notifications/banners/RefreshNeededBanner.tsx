import React from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router';

import { useTenant } from '@/context/TenantContext';
import type { RefreshNeededNotification } from '@/lib/notifications/resources';
import NotificationBanner from '../NotificationBanner';

export type RefreshNeededBannerProps = {
	notifications: readonly RefreshNeededNotification[];
	onClose?: () => void;
};

export default function RefreshNeededBanner({
	notifications,
	onClose,
}: Readonly<RefreshNeededBannerProps>): React.ReactElement | null {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const { buildPath } = useTenant();

	if (notifications.length === 0) return null;

	return (
		<NotificationBanner
			id="message-refresh-needed"
			level="warning"
			onClose={onClose}
			action={{
				label: t('layout.messageRefreshNeededView'),
				onClick: () => navigate(buildPath(`credential/${notifications[0].subject.id}`)),
			}}
		>
			{t('layout.messageRefreshNeeded', { count: notifications.length })}
		</NotificationBanner>
	);
}
