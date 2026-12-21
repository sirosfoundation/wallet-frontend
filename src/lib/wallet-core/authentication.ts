import type { AuthenticationResult, AuthenticationStrength, WalletHost } from '@sirosfoundation/siros-wallet-core';
import type { LocalStorageKeystore } from '@/services/LocalStorageKeystore';
import { Declined } from './load';

type Session = Pick<LocalStorageKeystore, 'isOpen' | 'getUserHandleB64u' | 'verifyPasskey'>;

/** Report only the factors actually verified for this review. A null result declines it. */
export type Authenticate = (request: {
	account: string;
	need: AuthenticationStrength;
	signal: AbortSignal;
}) => Promise<AuthenticationResult | null>;

/** Capture one unlocked account and the cancellation signal for this operation. */
export function walletAuthentication(
	current: () => Session | null | undefined,
	signal: AbortSignal,
	authenticate?: Authenticate,
): NonNullable<WalletHost['authentication']> {
	const owner = current();
	const account = owner?.isOpen() && owner.getUserHandleB64u();
	function inSession(store: Session | null | undefined): store is Session {
		return !!account && !signal.aborted && !!store?.isOpen() && store.getUserHandleB64u() === account;
	}

	return async ({ need }) => {
		const store = current();
		if (!account || !inSession(store)) throw new Declined();
		let evidence: AuthenticationResult | null;
		try {
			if (authenticate) {
				evidence = await authenticate({ account, need, signal });
			} else {
				// WebAuthn user verification does not identify a second factor category.
				if (need !== 'presence') throw new Declined();
				await store.verifyPasskey(signal);
				evidence = {
					completed_at: Math.floor(Date.now() / 1000),
					factors: [{ category: 'possession', holder: 'software' }],
				};
			}
		} catch {
			throw new Declined();
		}
		if (!evidence || !inSession(current())) throw new Declined();
		return evidence;
	};
}
