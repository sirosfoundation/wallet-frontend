// Copyright 2026 SIROS Foundation. BSD 2-Clause License.
import { createWmpPresentation } from '@sirosfoundation/siros-wallet-core/wmp.js';
import { ALLOWED_TRANSPORTS, DIRECT_TRANSPORT_ALLOWED, ENGINE_URL, OHTTP_RELAY, WALLET_ENGINE_MODE } from '@/config';
import { browserSession, type CurrentSession, requiresOblivious } from './network';

/** QR and link policy. The Digital Credentials API always runs locally. */
export function presentationMode(current: CurrentSession) {
	return requiresOblivious(current()) ? 'local' : WALLET_ENGINE_MODE;
}

export function localAvailable(current: CurrentSession) {
	const session = current();
	if (requiresOblivious(session)) return !!(session.obliviousKeyConfig && OHTTP_RELAY);
	// Explicit local mode can use /proxy. Local-first prefers WMP when direct HTTP is disabled.
	if (WALLET_ENGINE_MODE === 'local') return ALLOWED_TRANSPORTS.length > 0;
	return DIRECT_TRANSPORT_ALLOWED;
}

export async function createRemote(current: CurrentSession, signal: AbortSignal) {
	if (!ENGINE_URL || presentationMode(current) === 'local') return;
	const session = browserSession(current, signal);
	return createWmpPresentation({
		...session,
		url: ENGINE_URL,
		check() {
			session.check();
			if (requiresOblivious(current())) throw new Error('Wallet network changed');
		},
	});
}
