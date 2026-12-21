import { FC, PropsWithChildren, useContext, useEffect, useMemo, useState } from 'react';
import { ZkpServiceContext } from './ZkpServiceContext';
import SessionContext from './SessionContext';
import { ZKP_LONGFELLOW_URL, ZKP_PRESENTER_URL, ZKP_VEGA_URL } from '@/config';
import { createZkpHost, ZkpService } from '@/lib/zkp-service';
import { logger } from '@/logger';
import ZkpWorker from '@/lib/zkp-service/worker?worker';

/** One lazy worker per unlocked wallet. Locking or switching accounts drops all proof state. */
export const ZkpServiceContextProvider: FC<PropsWithChildren> = ({ children }) => {
	const { isLoggedIn, keystore } = useContext(SessionContext);
	const account = isLoggedIn ? keystore.getUserHandleB64u() : null;
	const [active, setActive] = useState<{ account: string; service: ZkpService }>();

	useEffect(() => {
		if (!ZKP_PRESENTER_URL || !account) return;

		try {
			const service = new ZkpService({
				host: createZkpHost({
					moduleUrl: ZKP_PRESENTER_URL,
					createWorker: () => new ZkpWorker(),
				}),
				artifacts: { longfellowUrl: ZKP_LONGFELLOW_URL, vegaUrl: ZKP_VEGA_URL },
			});
			setActive({ account, service });
			return () => {
				setActive(undefined);
				service.dispose();
			};
		} catch {
			logger.warn('[zkp] Configure a same-origin presenter URL to enable proofs');
		}
	}, [account]);

	const value = useMemo(() => ({
		zkpService: active && active.account === account ? active.service : null,
	}), [account, active]);

	return (
		<ZkpServiceContext.Provider value={value}>{children}</ZkpServiceContext.Provider>
	);
};
