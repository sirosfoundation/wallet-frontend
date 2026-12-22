import React, { useContext, useEffect } from 'react';
import CredentialsContext from '@/context/CredentialsContext';
import { prepareCredentialsForNativeWrapper } from '@/lib/native-wrapper';
import { logger } from '@/logger';
import { OPENID4VCI_REDIRECT_URI } from '@/config';
import type { NativeWrapper } from '@/lib/native-wrapper/types';
import SessionContext from '@/context/SessionContext';

declare global {
	interface Window {
		nativeWrapper?: NativeWrapper;
	}
}

export const NativeWrapperProvider = ({
	children,
}: React.PropsWithChildren) => {
	const { keystore, isLoggedIn } = useContext(SessionContext);
	const { getCalculatedWalletState } = keystore;
	const vcEntityList = useContext(CredentialsContext)?.vcEntityList;

	useEffect(() => {
		if (window.nativeWrapper) {
			window.nativeWrapper.isKeystoreOpen = async () => keystore.isOpen();
		}
	}, [keystore]);

	useEffect(() => {
		const bridge = window.nativeWrapper;
		if (typeof bridge?.updateAllCredentials !== 'function' || !isLoggedIn || !vcEntityList) return;
		const wallet = getCalculatedWalletState();
		if (!wallet) return;

		// The bridge replaces the entire tenant registry. Ignore a stale list
		// during account changes, and only clear it for a confirmed empty wallet.
		const current = new Map(wallet.credentials.map(c => [c.credentialId, c]));
		if (!vcEntityList.length && current.size) return;
		if (vcEntityList.some(vc => {
			const stored = current.get(vc.credentialId);
			return !stored || stored.batchId !== vc.batchId || stored.data !== vc.data || stored.kid !== vc.kid;
		})) return;

		let active = true;
		prepareCredentialsForNativeWrapper(vcEntityList).then(entries => {
			if (!active || getCalculatedWalletState() !== wallet || window.nativeWrapper !== bridge) return;
			bridge.updateAllCredentials?.(JSON.stringify(entries), OPENID4VCI_REDIRECT_URI);
		}).catch(() => logger.warn('Native credential registry update failed'));
		return () => { active = false; };
	}, [isLoggedIn, getCalculatedWalletState, vcEntityList]);

	return children;
};
