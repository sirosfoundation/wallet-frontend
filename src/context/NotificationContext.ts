import { createContext } from 'react';
import type { NotificationInbox } from '@/lib/notifications';
import type { Notification } from '@/lib/notifications/resources';

export const NO_NOTIFICATIONS: readonly Notification[] = [];

export type NotificationContextValue = {
	inbox: NotificationInbox | null;
	notifications: readonly Notification[];
};

export const NotificationContext = createContext<NotificationContextValue | null>(null);
