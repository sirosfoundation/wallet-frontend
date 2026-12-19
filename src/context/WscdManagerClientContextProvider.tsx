import {
	FC,
	PropsWithChildren,
	useEffect,
	useState,
	useMemo,
} from 'react';
import { WscdManagerClientContext } from './WscdManagerClientContext';
import {
	ExportedWscdContainerSchema,
	WscdManagerClient,
} from '@/lib/wscd-manager';
import { usePrivateData } from '@/hooks/usePrivateData';

export const WscdManagerClientContextProvider: FC<PropsWithChildren> = ({
	children,
}) => {
	const { privateData } = usePrivateData();
	const [client, setClient] = useState<WscdManagerClient | null>(null);

	useEffect(() => {
		const c = new WscdManagerClient();
		setClient(c);

		return () => {
			setClient(null);
			void c.dispose();
		};
	}, []);

	useEffect(() => {
		if (!client) return;
		client.setContainerImporter(async () => privateData.exportToWscdContainer());
		client.setContainerExporter(async (container) => {
			const exported = ExportedWscdContainerSchema.parse(container);

			await privateData.importFromWscdContainer(exported);
		});
	}, [client, privateData]);

	const value = useMemo(() => ({ wscdManagerClient: client }), [client]);

	return (
		<WscdManagerClientContext.Provider value={value}>
			{children}
		</WscdManagerClientContext.Provider>
	);
};
