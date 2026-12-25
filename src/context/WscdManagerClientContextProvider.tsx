import {
	FC,
	PropsWithChildren,
	useEffect,
	useContext,
	useState,
	useMemo,
} from 'react';
import { WscdManagerClientContext } from './WscdManagerClientContext';
import { WscdManagerClient } from '@/lib/wscd-manager';
import SessionContext from './SessionContext';

export const WscdManagerClientContextProvider: FC<PropsWithChildren> = ({
	children,
}) => {
	const { api, keystore } = useContext(SessionContext);
	// Never attach an old client's queued operations to a newly unlocked wallet.
	const epoch = keystore.getWalletSession();
	const [active, setActive] = useState<{ epoch: number; client: WscdManagerClient } | null>(null);
	const client = active && active.epoch === epoch ? active.client : null;

	useEffect(() => {
		if (epoch === null) return;
		const client = new WscdManagerClient();
		setActive({ epoch, client });
		return () => {
			setActive(null);
			void client.dispose();
		};
	}, [epoch]);

	useEffect(() => {
		if (!client) return;
		client.setContainerImporter(() => keystore.exportToWscdContainer());
		client.setContainerExporter(async (container) => {
			const [, newPrivateData, commit] =
				await keystore.importFromWscdContainer(container);
			if (keystore.getWalletSession() !== epoch) throw new Error('Wallet session ended');
			await api.updatePrivateData(newPrivateData);
			await commit();
		});
	}, [client, keystore, api, epoch]);

	const value = useMemo(() => ({ wscdManagerClient: client }), [client]);

	return (
		<WscdManagerClientContext.Provider value={value}>
			{children}
		</WscdManagerClientContext.Provider>
	);
};
