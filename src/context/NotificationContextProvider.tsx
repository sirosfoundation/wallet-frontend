import {
	FC,
	PropsWithChildren,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from 'react';
import { NO_NOTIFICATIONS, NotificationContext } from './NotificationContext';
import { NotificationInbox, NotificationStorage } from '@/lib/notifications';
import SessionContext from './SessionContext';
import { usePrivateData } from '@/hooks/usePrivateData';
import { WalletStateExtension } from '@/services/WalletStateSchema';

export const NotificationContextProvider: FC<PropsWithChildren> = ({
	children,
}) => {
	const { isLoggedIn } = useContext(SessionContext);
	const { privateData, state } = usePrivateData();

	const [inbox, setInbox] = useState<NotificationInbox | null>(null);

	const storageListenersRef = useRef<Set<Function>>(new Set());

	const storageRef = useRef<NotificationStorage | null>(null);
	storageRef.current = {
		read() {
			return privateData.state?.extensions?.[
				WalletStateExtension.NOTIFICATIONS
			];
		},
		async remove(ids) {
			await privateData.setExtensions(
				ids.map((id) => ({
					namespace: WalletStateExtension.NOTIFICATIONS,
					key: id,
					value: null,
				})),
			);
		},
		onChange(listener) {
			storageListenersRef.current.add(listener);

			return () => storageListenersRef.current.delete(listener);
		},
	};

	useEffect(() => {
		if (!isLoggedIn) return;

		const instance = new NotificationInbox({ storage: storageRef.current });

		setInbox(instance);

		return () => {
			instance?.dispose();
			setInbox(null);
		};
	}, [isLoggedIn]);

	useEffect(() => {
		for (const listener of storageListenersRef.current) listener();
	}, [state]);

	const subscribe = useCallback(
		(onChange: () => void) => inbox?.subscribe(onChange) ?? (() => {}),
		[inbox],
	);
	const notifications = useSyncExternalStore(
		subscribe,
		() => inbox?.getSnapshot() ?? NO_NOTIFICATIONS,
	);

	const value = useMemo(
		() => ({ inbox, notifications }),
		[inbox, notifications],
	);

	return (
		<NotificationContext.Provider value={value}>
			{children}
		</NotificationContext.Provider>
	);
};
