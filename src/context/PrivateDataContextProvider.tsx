import {
	FC,
	PropsWithChildren,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from 'react';
import { PrivateDataContext } from './PrivateDataContext';
import { logger } from '@/logger';
import {
	PrivateData,
	PrivateDataApiClient,
	PrivateDataLocalStore,
	PrivateDataManager,
} from '@/lib/private-data';
import { useHttpClient } from '@/hooks/useHttpClient';
import { useAuthTokens } from '@/hooks/useAuthTokens';

export const PrivateDataContextProvider: FC<PropsWithChildren> = ({
	children,
}) => {
	const httpClient = useHttpClient();
	const authTokens = useAuthTokens();

	// Refs, so that the services are created once and still use the latest.
	const httpClientRef = useRef(httpClient);
	httpClientRef.current = httpClient;

	const authTokensRef = useRef(authTokens);
	authTokensRef.current = authTokens;

	const [apiClient] = useState(() => new PrivateDataApiClient({
		httpClient: httpClientRef.current,
		getAuthToken: async () =>
			(await authTokensRef.current.ensureBackendToken()).raw,
	}));

	const [manager] = useState(() => new PrivateDataManager({
		localStorage: window.localStorage,
		sessionStorage: window.sessionStorage,
		apiClient,
	}));

	const [localStore] = useState(
		() => new PrivateDataLocalStore(window.indexedDB),
	);

	const [privateData] = useState(() => new PrivateData({
		manager,
		apiClient,
		localStore,
	}));

	useEffect(() => {
		void (async () => {
			try {
				await privateData.resume();
			} catch (error) {
				logger.error('Failed to resume private data session', error);
			}
		})();
	}, [privateData]);

	useEffect(() => {
		return () => {
			manager.dispose();
			void localStore.close();
		};
	}, [manager, localStore]);

	const subscribe = useCallback(
		(listener: () => void) => privateData.subscribe(listener),
		[privateData],
	);
	const getSnapshot = useCallback(() => privateData.state, [privateData]);
	const state = useSyncExternalStore(subscribe, getSnapshot);

	const value = useMemo(() => ({
		privateData,
		manager,
		isOpen: state !== null,
		state,
	}), [privateData, state, manager]);

	return (
		<PrivateDataContext.Provider value={value}>
			{children}
		</PrivateDataContext.Provider>
	);
};
