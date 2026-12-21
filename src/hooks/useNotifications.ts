import { useCallback, useContext, useMemo, useSyncExternalStore } from 'react';
import { NO_NOTIFICATIONS, NotificationContext } from '@/context/NotificationContext';
import { OpenIdReissuanceContext } from '@/context/OpenIdReissuanceContext';
import { refreshNeededNotifications } from '@/lib/notifications/producers/refresh-needed';
import type { Notification } from '@/lib/notifications/resources';

/**
 * Stored notifications, plus the ones computed from current state.
 */
export function useNotifications(): readonly Notification[] {
	const stored = useContext(NotificationContext)?.notifications ?? NO_NOTIFICATIONS;
	const reissuer = useContext(OpenIdReissuanceContext);

	const reissuerSnapshot = useSyncExternalStore(
		useCallback(
			(onChange: () => void) => reissuer?.subscribe(onChange) ?? (() => {}),
			[reissuer],
		),
		() => reissuer?.getSnapshot(),
	);

	return useMemo(() => {
		const computed = reissuerSnapshot
			? refreshNeededNotifications(reissuerSnapshot.notices)
			: [];
		return computed.length > 0 ? [...stored, ...computed] : stored;
	}, [stored, reissuerSnapshot]);
}
