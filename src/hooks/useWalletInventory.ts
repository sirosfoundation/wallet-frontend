import { useCallback, useContext, useEffect, useMemo, useRef } from 'react';
import i18n from '@/i18n';
import OpenID4VPContext from '@/context/OpenID4VPContext';
import SessionContext from '@/context/SessionContext';
import { browserProofSupport } from '@/lib/wallet-core/proofs';
import { openWalletInventory, type WalletInventory } from '@/lib/wallet-core/inventory';

/** Retain registrations across presentations within the same unlocked account. */
export function useWalletInventory() {
	const { keystore } = useContext(SessionContext);
	const active = keystore?.isOpen() ? keystore.getUserHandleB64u() : null;
	const { matching, openProofs } = useContext(OpenID4VPContext);
	const owner = useMemo(() => ({ active, matching, openProofs }), [active, matching, openProofs]);
	const latest = useRef({ owner, keystore });
	latest.current = { owner, keystore };
	const owned = useRef<Promise<WalletInventory> | undefined>(undefined);

	const mounted = useRef<typeof owner | undefined>(undefined);
	useEffect(() => {
		mounted.current = owner;
		return () => {
			mounted.current = undefined;
			const previous = owned.current;
			owned.current = undefined;
			void previous?.then(inventory => inventory.close(), () => {});
		};
	}, [owner]);

	return useCallback(async () => {
		if (!owner.active || mounted.current !== owner || latest.current.owner !== owner) throw new Error('Wallet session ended');
		const pending = owned.current ??= openWalletInventory(
			() => mounted.current === owner && latest.current.owner === owner ? latest.current.keystore : null,
			{
				locales: () => [i18n.resolvedLanguage || 'en', ...navigator.languages],
				...owner.matching,
				proofs: owner.matching?.proofs ?? (owner.openProofs ? undefined : browserProofSupport(() => latest.current.keystore)),
			},
		);
		try {
			const inventory = await pending;
			if (latest.current.owner !== owner || pending !== owned.current) throw new Error('Wallet session ended');
			return inventory;
		} catch (error) {
			if (owned.current === pending) owned.current = undefined;
			throw error;
		}
	}, [owner]);
}
