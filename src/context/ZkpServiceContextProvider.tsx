import { FC, PropsWithChildren, useEffect, useMemo, useState } from 'react';
import { ZkpServiceContext } from './ZkpServiceContext';
import { ZKP_LONGFELLOW_URL, ZKP_PRESENTER_URL, ZKP_VEGA_URL } from '@/config';
import { createZkpHost, ZkpService } from '@/lib/zkp-service';
import ZkpWorker from '@/lib/zkp-service/worker?worker';

/**
 * Owns the ZKP service for the app's lifetime.
 *
 * Nothing is loaded here: the service fetches the presenter module and the
 * circuit artifacts on the first ask, and they are tens of megabytes. A wallet
 * that never makes a zero-knowledge presentation never pays for one.
 *
 * Where the deployment serves no presenter the value is `null`, which consumers
 * read as "this wallet cannot prove" rather than as an error.
 */
export const ZkpServiceContextProvider: FC<PropsWithChildren> = ({ children }) => {
	const [service, setService] = useState<ZkpService | null>(null);

	useEffect(() => {
		if (!ZKP_PRESENTER_URL) return;

		const zkp = new ZkpService({
			host: createZkpHost({
				moduleUrl: ZKP_PRESENTER_URL,
				createWorker: () => new ZkpWorker(),
			}),
			artifacts: {
				...(ZKP_LONGFELLOW_URL ? { longfellowUrl: ZKP_LONGFELLOW_URL } : {}),
				...(ZKP_VEGA_URL ? { vegaUrl: ZKP_VEGA_URL } : {}),
			},
		});
		setService(zkp);

		return () => {
			setService(null);
			zkp.dispose();
		};
	}, []);

	const value = useMemo(() => ({ zkpService: service }), [service]);

	return (
		<ZkpServiceContext.Provider value={value}>{children}</ZkpServiceContext.Provider>
	);
};
