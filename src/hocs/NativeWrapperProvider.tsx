import React, { useContext, useEffect } from 'react';
import { OPENID4VCI_REDIRECT_URI } from '@/config';
import { NativeWrapper } from '@/lib/native-wrapper/types';
import SessionContext from '@/context/SessionContext';

declare global {
	interface Window {
		nativeWrapper?: NativeWrapper;
	}
}

export const NativeWrapperProvider = ({
	children,
}: React.PropsWithChildren) => {
	const { keystore } = useContext(SessionContext);

	useEffect(() => {
		if (window.nativeWrapper) {
			window.nativeWrapper.isKeystoreOpen = async () => keystore.isOpen();
		}
	}, [keystore]);

	// Only older wrappers expose this API. Native SDKs own picker registration.
	useEffect(() => {
		window.nativeWrapper?.updateAllCredentials?.('[]', OPENID4VCI_REDIRECT_URI);
	}, []);

	return children;
};
