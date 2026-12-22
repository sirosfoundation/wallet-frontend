// components/Notifications/NotificationOfflineWarning.tsx
import React, { useContext } from 'react';
import { useTranslation, Trans } from 'react-i18next';

import StatusContext from '@/context/StatusContext';
import NotificationBanner from './NotificationBanner';

export type NotificationOfflineWarningProps = {
	onClose?: () => void;
};

function NotificationOfflineWarning({
	onClose,
}: Readonly<NotificationOfflineWarningProps>): React.ReactElement | null {
	useTranslation(); // This ensures reactivity to language changes

	const { isOnline } = useContext(StatusContext);

	if (isOnline !== false) return null;

	return (
		<NotificationBanner
			id="message-offline"
			level="warning"
			onClose={onClose}
		>
			<Trans
				i18nKey="layout.messageOffline"
				components={{ strong: <strong /> }}
			/>
		</NotificationBanner>
	);
}

export default NotificationOfflineWarning;
