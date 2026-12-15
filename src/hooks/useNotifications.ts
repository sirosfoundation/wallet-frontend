import { useContext } from 'react';
import { NO_NOTIFICATIONS, NotificationContext } from '@/context/NotificationContext';
import type { Notification } from '@/lib/notifications/resources';

export function useNotifications(): readonly Notification[] {
	return useContext(NotificationContext)?.notifications ?? NO_NOTIFICATIONS;
}
