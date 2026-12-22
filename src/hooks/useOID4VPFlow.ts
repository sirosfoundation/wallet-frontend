// Copyright 2026 SIROS Foundation. BSD 2-Clause License.
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Act, ReviewChoice } from '@sirosfoundation/siros-wallet-core';
import type { PresentCredentialsFlowView } from '@/components/flows/PresentCredentialsFlow';
import { ALLOWED_TRANSPORTS } from '@/config';
import { OIDFlowError } from '@/lib/openid-flow/errors';
import { DCAPISession } from '@/lib/openid-flow/platforms/dc-api';
import type { OIDFlowCallbackURL } from '@/lib/openid-flow/types/OIDFlowTypes';
import { translateOIDFlowError } from '@/lib/openid-flow/utils/translateOIDFlowError';
import { sanitizeRedirectUrl } from '@/lib/utils/sanitizeRedirectUrl';
import { useStatusContext } from './useStatusContext';
import { useWalletCore } from './useWalletCore';

/** Map local refusals to the same messages as the other OpenID flows. */
function presentationError(reason: string | null, rule?: string | null) {
	let code = reason || 'INVALID_REQUEST';
	if (rule === 'authenticate.a6') code = 'UNTRUSTED_VERIFIER';
	switch (code) {
		case 'no_match':
		case 'vp_formats_not_supported': code = 'NO_MATCHING_CREDENTIALS'; break;
		case 'insufficient': code = 'INSUFFICIENT_CREDENTIALS'; break;
		case 'wallet_locked': code = 'WALLET_STATE_UNAVAILABLE'; break;
		case 'delivery_failed': code = 'RESPONSE_ERROR'; break;
		case 'invalid_request_uri':
		case 'invalid_request_uri_method':
		case 'invalid_request_object': code = 'INVALID_REQUEST'; break;
	}
	return new OIDFlowError({ code, message: code });
}

function safeRedirect(uri: string) {
	try {
		return sanitizeRedirectUrl(uri);
	} catch {
		// A rejected return link cannot undo a successful submission.
		return undefined;
	}
}

/** Run one callback for one unlocked wallet. Only the core may send a response. */
export default function useOID4VPFlow(
	callback: OIDFlowCallbackURL,
	finish: () => void,
): PresentCredentialsFlowView {
	const wallet = useWalletCore();
	const { type, url: { href } } = callback;
	const { blockUpdates } = useStatusContext();
	const { t } = useTranslation();
	const [view, setView] = useState<PresentCredentialsFlowView>({ status: 'loading' });
	const owner = useRef(wallet);
	const current = useRef({ finish, t, blockUpdates });
	current.current = { finish, t, blockUpdates };

	useEffect(() => {
		if (owner.current && wallet !== owner.current) {
			current.current.finish();
			return;
		}
		if (!wallet) return;
		owner.current = wallet;
		const controller = new AbortController();
		const { signal } = controller;
		let session: DCAPISession | undefined;

		let finished = false;
		function close(redirectUri?: string) {
			if (finished || signal.aborted) return;
			finished = true;
			if (redirectUri) {
				window.location.href = redirectUri;
				return;
			}
			session?.close();
			current.current.finish();
		}

		function ask<T>(render: (answer: (value: T) => void) => PresentCredentialsFlowView) {
			signal.throwIfAborted();
			return new Promise<T>((resolve, reject) => {
				const abort = () => reject(signal.reason);
				signal.addEventListener('abort', abort, { once: true });
				let closed = false;
				setView(render(answer => {
					if (closed || signal.aborted) return;
					closed = true;
					signal.removeEventListener('abort', abort);
					setView({ status: 'loading' });
					resolve(answer);
				}));
			});
		}

		function message(error: OIDFlowError) {
			return translateOIDFlowError(current.current.t, error, 'vpFlowError');
		}

		function fail(reason: OIDFlowError | string, redirectUri?: string) {
			const copy = typeof reason === 'string'
				? { title: current.current.t('openIdCallback.vpFlowError.title'), description: reason }
				: message(reason);
			setView({ status: 'error', state: { ...copy, redirectUri, onClose: () => close(redirectUri) } });
		}

		async function run() {
			window.history.replaceState(window.history.state, '', window.location.pathname);
			if (type === 'dc_api_request') {
				session = new DCAPISession(new URL(href));
			} else if (!ALLOWED_TRANSPORTS.length) {
				return fail(current.current.t('openIdCallback.vpFlowError.transportDisabled'));
			}
			const request = session ? await session.initialize(signal) : href;
			signal.throwIfAborted();
			let verifierName = '';
			let withheld: OIDFlowError | undefined;
			const result = await wallet.present(request, {
				signal,
				deliver: session && (response => session.respond(response)),
				review: async screen => {
					const { name, client_name, domain, id } = screen.verifier;
					const label = name ?? client_name;
					verifierName = (typeof label === 'string' ? label : label?.text) || domain || id;
					const choice = await ask<ReviewChoice | null>(answer => ({
						status: 'request', request: screen, strongAuthentication: wallet.strongAuthentication,
						onAccept: answer, onDecline: () => answer(null),
					}));
					signal.throwIfAborted();
					if (choice) {
						const sending = current.current.t('presentCredentialsFlow.sharing.sending');
						setView({ status: 'sharing', messages: [sending] });
					}
					return choice;
				},
				heldError: async ({ error, recipient }) => {
					const origin = typeof request === 'string' ? undefined : request.verifiedOrigin;
					const host = recipient.kind === 'dc_api' ? origin : recipient.host;
					const local = presentationError(error);
					if (!host || recipient.kind === 'unverified') {
						withheld = local;
						return { act: 'dismiss' };
					}
					const act = await ask<Act>(onClose => ({
						status: 'held-error', ...message(local), error, recipient: host, onClose,
					}));
					return { act };
				},
			});
			signal.throwIfAborted();
			const { delivery } = result;
			const { t } = current.current;
			// Close only after the SDK finishes recording usage.
			if (delivery.channel === 'dc_api') {
				if (!session) return fail(t('openIdCallback.vpFlowError.dcApiFailed'));
				return close();
			}
			if (delivery.channel === 'invalid_answer') return fail(t('openIdCallback.vpFlowError.invalidAnswer'));
			const redirectUri = delivery.channel === 'redirect' && !session ? safeRedirect(delivery.uri) : undefined;
			if (withheld) return fail(withheld);
			if (result.status === 'cancelled') {
				if (redirectUri) return fail(presentationError('USER_CANCELLED'), redirectUri);
				return close();
			}
			if (result.status === 'refused') {
				// After consent, the same 'unmet' rule can also mean authentication failed.
				const noMatch = result.rule === 'unmet' && !verifierName;
				return fail(presentationError(noMatch ? 'no_match' : result.reason, result.rule), redirectUri);
			}
			if (session || delivery.channel === 'unavailable') return fail(t('openIdCallback.vpFlowError.deliveryUnknown'));

			const warning = result.historyWarning ? t('openIdCallback.vpFlowError.historyFailed') : undefined;
			setView({ status: 'shared', result: { verifierName, redirectUri, warning }, onClose: () => close(redirectUri) });
		}

		// Strict Mode disposes of the first mount before this callback can start.
		queueMicrotask(async () => {
			if (signal.aborted) return;
			const release = current.current.blockUpdates('oid4vp-flow');
			signal.addEventListener('abort', release, { once: true });
			try {
				await run();
			} catch (error) {
				if (signal.aborted) return;
				const { t } = current.current;
				const code = error?.code;
				if (code === 'delivery_unknown') return fail(t('openIdCallback.vpFlowError.deliveryUnknown'));
				if (session && (!code || code === 'delivery_failed')) return fail(t('openIdCallback.vpFlowError.dcApiFailed'));
				if (error instanceof OIDFlowError) return fail(error);
				fail(presentationError(typeof code === 'string' ? code : 'FLOW_ERROR'));
			} finally {
				signal.removeEventListener('abort', release);
				if (!signal.aborted) release();
			}
		});
		return () => controller.abort();
	}, [wallet, href, type]);
	return wallet === owner.current ? view : { status: 'loading' };
}
