import React, { useContext, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import CredentialsContext from '@/context/CredentialsContext';
import { prepareCredentialsForNativeWrapper } from '@/lib/native-wrapper';
import { logger } from '@/logger';
import { OPENID4VCI_REDIRECT_URI } from '@/config';
import { useTenant } from '@/context/TenantContext';
import type { NativeWrapper } from '@/lib/native-wrapper/types';
import SessionContext from '@/context/SessionContext';
import { WalletCoreContext } from '@/context/WalletCoreContext';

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
	const { isMultiTenant, buildPath } = useTenant();
	// Android keys its picker registry by callback URL. Each tenant needs its own.
	const callback = isMultiTenant ? new URL(buildPath('cb'), window.location.origin).href : OPENID4VCI_REDIRECT_URI;
	const { i18n } = useTranslation();
	const language = window.nativeWrapper?.getDcApiLanguage?.() || i18n.resolvedLanguage || 'en';
	const ancestors = useContext(WalletCoreContext)?.ancestors;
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
		prepareCredentialsForNativeWrapper(vcEntityList, language, Object.keys(i18n.options.resources ?? {}), ancestors).then(entries => {
			if (!active || getCalculatedWalletState() !== wallet || window.nativeWrapper !== bridge) return;
			// The visible card represents a batch. Only a singleton identifies one SDK record.
			const instances = new Map<string, string | undefined>();
			for (const { batchId, credentialId } of wallet.credentials) {
				const batch = String(batchId);
				instances.set(batch, instances.has(batch) ? undefined : String(credentialId));
			}
			for (const entry of entries) entry.credentialId = instances.get(entry.id);
			bridge.updateAllCredentials?.(JSON.stringify(entries), callback);
		}).catch(() => logger.warn('Native credential registry update failed'));
		return () => { active = false; };
	}, [isLoggedIn, getCalculatedWalletState, vcEntityList, callback, language, i18n, ancestors]);

	return children;
};
