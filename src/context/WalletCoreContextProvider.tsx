// Copyright 2026 SIROS Foundation. BSD 2-Clause License.
import { type PropsWithChildren, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useWscdManagerClient } from '@/hooks/useWscdManagerClient';
import { getTenantFromUrlPath } from '@/lib/tenant';
import { createWalletCore, type PresentationCapabilities, type WalletCore } from '@/lib/wallet-core/WalletCore';
import SessionContext from './SessionContext';
import CredentialsContext from './CredentialsContext';
import { WalletCoreContext } from './WalletCoreContext';

export function WalletCoreContextProvider({
	children, matching, authenticate, openProofs,
}: PropsWithChildren<PresentationCapabilities>) {
	const session = useContext(SessionContext);
	const cards = useContext(CredentialsContext)?.vcEntityList;
	const client = useWscdManagerClient();
	const epoch = session.keystore.getWalletSession();
	const account = epoch == null ? null : session.keystore.getUserHandleB64u();
	const tenant = getTenantFromUrlPath();
	const owner = useMemo(() => ({ epoch, account, tenant, client, matching, authenticate, openProofs }),
		[epoch, account, tenant, client, matching, authenticate, openProofs]);
	const latest = useRef({ owner, session, cards });
	latest.current = { owner, session, cards };
	const [active, setActive] = useState<{ owner: typeof owner; wallet: WalletCore } | null>(null);

	useEffect(() => {
		if (!owner.client || !owner.account || owner.epoch == null) {
			setActive(null);
			return;
		}
		let live = true;
		function current() {
			const { session, owner: activeOwner } = latest.current;
			if (!live || activeOwner !== owner || getTenantFromUrlPath() !== owner.tenant ||
				session.keystore.getWalletSession() !== owner.epoch ||
				session.keystore.getUserHandleB64u() !== owner.account) {
				throw new Error('Wallet session ended');
			}
			return session;
		}
		const wallet = createWalletCore(current, owner.client, owner, () => latest.current.cards);
		setActive({ owner, wallet });

		return () => {
			live = false;
			void wallet.dispose();
		};
	}, [owner]);

	const wallet = active?.owner === owner ? active.wallet : null;
	const credentials = session.keystore.getCalculatedWalletState()?.credentials;
	useEffect(() => {
		if (!wallet) return;
		// Unlock, new copies and expiry drive refresh independently of verifier requests.
		async function refresh() {
			if (document.hidden) return;
			try {
				await wallet.refreshStatus({ onlyStale: true });
			} catch {
				// Unknown status keeps a copy unavailable until a successful refresh.
			}
		}
		void refresh();
		const interval = window.setInterval(refresh, 60_000);
		document.addEventListener('visibilitychange', refresh);
		return () => {
			window.clearInterval(interval);
			document.removeEventListener('visibilitychange', refresh);
		};
	}, [wallet, credentials]);

	return <WalletCoreContext.Provider value={wallet}>
		{children}
	</WalletCoreContext.Provider>;
}
