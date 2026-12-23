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
	const { privateData, isOpen } = usePrivateData();
	const [client, setClient] = useState<WscdManagerClient | null>(null);

	useEffect(() => {
		if (!isOpen) return;

		const c = new WscdManagerClient();
		c.setContainerImporter(async () => privateData.exportToWscdContainer());
		c.setContainerExporter(async (container) => {
			const exported = ExportedWscdContainerSchema.parse(container);

			await privateData.importFromWscdContainer(exported);
		});
		setClient(c);

		return () => {
			setClient(null);
			void c.dispose();
		};
	}, [isOpen, privateData]);

	const value = useMemo(() => ({ wscdManagerClient: client }), [client]);

	return (
		<WscdManagerClientContext.Provider value={value}>
			{children}
		</WscdManagerClientContext.Provider>
	);
};
