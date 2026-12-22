import React from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router';

import { useTenant } from '@/context/TenantContext';
import type { CredentialChangedNotification } from '@/lib/notifications/resources';
import NotificationBanner from '../NotificationBanner';

export type CredentialChangedBannerProps = {
	notifications: readonly CredentialChangedNotification[];
	onClose?: () => void;
};

export default function CredentialChangedBanner({
	notifications,
	onClose,
}: Readonly<CredentialChangedBannerProps>): React.ReactElement | null {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const { buildPath } = useTenant();

	if (notifications.length === 0) return null;

	const newest = notifications.reduce((a, b) => (b.createdAt > a.createdAt ? b : a));

	return (
		<NotificationBanner
			id="message-credential-changed"
			level="info"
			onClose={onClose}
			action={{
				label: t('layout.messageCredentialChangedView'),
				onClick: () => navigate(buildPath(`credential/${newest.subject.id}`)),
			}}
		>
			{t('layout.messageCredentialChanged', { count: notifications.length })}
		</NotificationBanner>
	);
}
