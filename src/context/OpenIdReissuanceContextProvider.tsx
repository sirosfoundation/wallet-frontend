import {
	FC,
	PropsWithChildren,
	useContext,
	useState,
	useEffect,
	useRef,
	useLayoutEffect,
} from 'react';
import SessionContext from '@/context/SessionContext';
import CredentialsContext from '@/context/CredentialsContext';
import { usePrivateData } from '@/hooks/usePrivateData';
import { OID4VCI_FLOW_LOCK, useOID4VCIFlow } from '@/hooks/useOID4VCIFlow';
import { OpenIdGetRefreshEntry, OpenIdReissue, OpenIdReissuer } from '@/lib/openid-reissuance';
import { withLock } from '@/lib/utils/lock';
import StatusContext from '@/context/StatusContext';
import { logger } from '@/logger';
import { OpenIdReissuanceContext } from './OpenIdReissuanceContext';
import { WalletStateExtension } from '@/services/WalletStateSchema';
import { parseOID4VCIRefreshEntry } from '@/services/extensions/oid4vci-refresh';

export const OpenIdReissuanceContextProvider: FC<PropsWithChildren> = ({
	children,
}) => {
	const { isOnline, isSafeToUpdate, blockUpdates } = useContext(StatusContext);
	const { isLoggedIn } = useContext(SessionContext);
	const { privateData } = usePrivateData();
	const { vcEntityList } = useContext(CredentialsContext);

	const { refreshCredential, handleReceivedCredentials } = useOID4VCIFlow();

	const [reissuer, setReissuer] = useState<OpenIdReissuer | null>(null);

	const getRefreshEntryRef = useRef<OpenIdGetRefreshEntry | null>(null);
	const reissueRef = useRef<OpenIdReissue | null>(null);

	useLayoutEffect(() => {
		getRefreshEntryRef.current = (batchId) => {
			const refreshEntries = privateData.state
				?.extensions
				?.[WalletStateExtension.OID4VCI_REFRESH];

			return parseOID4VCIRefreshEntry(refreshEntries?.[String(batchId)]);
		};
		reissueRef.current = async (batchId, signal) => {
			const unblockUpdates = blockUpdates('oid4vci-reissue');

			try {
				const refreshResult = await refreshCredential(batchId);
				if (signal.aborted) return false;
				if (!refreshResult.success || !refreshResult?.credentials?.length) {
					logger.warn('Failed to refresh credentials');
					return false;
				}

				const handleResult = await handleReceivedCredentials(
					refreshResult.credentials,
					refreshResult.credentialIssuerIdentifier,
					refreshResult.selectedCredentialConfigurationId,
					refreshResult.flowId,
					{
						dpopJwk: refreshResult.dpopJwk,
						dpopKeyId: refreshResult.dpopKeyId,
						refreshToken: refreshResult.refreshToken,
					},
					batchId,
					signal,
				);

				if (!handleResult.success) {
					logger.warn('Failed to handle received credentials');
					return false;
				}

				return true;
			} finally {
				unblockUpdates();
			}
		};
	});

	useEffect(() => {
		if (!isLoggedIn) return;

		const instance = new OpenIdReissuer({
			reissue: (batchId, signal) => reissueRef.current!(batchId, signal),
			getRefreshEntry: (batchId) => getRefreshEntryRef.current!(batchId),
			withLock: (task) => withLock(OID4VCI_FLOW_LOCK, task),
		});
		setReissuer(instance);

		return () => {
			instance.dispose();
			setReissuer(null);
		};
	}, [isLoggedIn]);

	useEffect(() => {
		if (!reissuer) return;
		reissuer.setOnline(isOnline);
		reissuer.setCredentials(vcEntityList ?? []);
		reissuer.setCanRun(isSafeToUpdate); // last: the only one that can start work
	}, [reissuer, isOnline, vcEntityList, isSafeToUpdate]);

	// Timers are throttled in hidden tabs and paused while the device sleeps.
	useEffect(() => {
		if (!reissuer) return;

		const onVisibilityChange = () => {
			if (document.visibilityState === 'visible') reissuer.recheck();
		};

		document.addEventListener('visibilitychange', onVisibilityChange);
		return () => document.removeEventListener('visibilitychange', onVisibilityChange);
	}, [reissuer]);

	return (
		<OpenIdReissuanceContext.Provider value={reissuer}>
			{children}
		</OpenIdReissuanceContext.Provider>
	);
};
