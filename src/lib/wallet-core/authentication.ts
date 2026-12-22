import type { AuthenticationResult, AuthenticationStrength } from '@sirosfoundation/siros-wallet-core';
import type { SessionOptions } from '@sirosfoundation/siros-wallet-core/session.js';
import type { LocalStorageKeystore } from '@/services/LocalStorageKeystore';
import { Declined } from './load';

type Session = Pick<LocalStorageKeystore, 'getWalletSession' | 'getUserHandleB64u' | 'verifyPasskey'>;

/** Report only the factors actually verified for this review. A null result declines it. */
export type Authenticate = (request: {
	account: string;
	need: AuthenticationStrength;
	signal: AbortSignal;
}) => Promise<AuthenticationResult | null>;

/** Bind authentication to one unlock and honor each operation’s cancellation signal. */
export function walletAuthentication(
	current: () => Session | null | undefined,
	authenticate?: Authenticate,
): NonNullable<SessionOptions['authenticate']> {
	const owner = current();
	const account = owner?.getUserHandleB64u();
	const epoch = owner?.getWalletSession();
	function inSession(store: Session | null | undefined, signal: AbortSignal): store is Session {
		return !!account && !signal.aborted && epoch != null &&
			store?.getWalletSession() === epoch && store.getUserHandleB64u() === account;
	}

	return async ({ need }, signal) => {
		const store = current();
		if (!account || !inSession(store, signal)) throw new Declined();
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
		if (!evidence || !inSession(current(), signal)) throw new Declined();
		return evidence;
	};
}
