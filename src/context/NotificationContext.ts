import { createContext } from 'react';
import type { NotificationInbox } from '@/lib/notifications';
import type { StoredNotification } from '@/lib/notifications/resources';

export const NO_NOTIFICATIONS: readonly StoredNotification[] = [];

export type NotificationContextValue = {
	inbox: NotificationInbox | null;
	notifications: readonly StoredNotification[];
};

export const NotificationContext = createContext<NotificationContextValue | null>(null);
