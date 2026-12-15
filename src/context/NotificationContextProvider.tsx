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
import { WalletStateExtension } from '@/services/WalletStateSchema';

export const NotificationContextProvider: FC<PropsWithChildren> = ({
	children,
}) => {
	const { isLoggedIn, keystore, api } = useContext(SessionContext);
	const { getCalculatedWalletState } = keystore;

	const [inbox, setInbox] = useState<NotificationInbox | null>(null);

	const getStateRef = useRef(getCalculatedWalletState);
	getStateRef.current = getCalculatedWalletState;

	const keystoreRef = useRef(keystore);
	keystoreRef.current = keystore;

	const apiRef = useRef(api);
	apiRef.current = api;

	const storageListenersRef = useRef<Set<Function>>(new Set());

	const storageRef = useRef<NotificationStorage | null>(null);
	storageRef.current = {
		read() {
			return getStateRef.current()?.extensions?.[
				WalletStateExtension.NOTIFICATIONS
			];
		},
		async remove(ids) {
			const [, privateData, commit] = await keystoreRef.current.setExtensions(
				ids.map((id) => ({
					namespace: WalletStateExtension.NOTIFICATIONS,
					key: id,
					value: null,
				})),
			);
			await apiRef.current.updatePrivateData(privateData);
			await commit();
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
			storageListenersRef.current.clear();
			storageRef.current = null;
		};
	}, [isLoggedIn]);

	useEffect(() => {
		for (const listener of storageListenersRef.current) listener();
	}, [getCalculatedWalletState]);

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
