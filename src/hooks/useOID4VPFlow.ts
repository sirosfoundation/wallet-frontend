// Copyright 2026 SIROS Foundation. BSD 2-Clause License.
import { useEffect, useRef, useState } from 'react';
import i18n, { getLanguage } from '@/i18n';
import type { Act, ReviewChoice } from '@sirosfoundation/siros-wallet-core';
import { abortable } from '@sirosfoundation/siros-wallet-core/browser.js';
import type { PresentCredentialsFlowView } from '@/components/flows/PresentCredentialsFlow';
import { ALLOWED_TRANSPORTS } from '@/config';
import { OIDFlowError } from '@/lib/openid-flow/errors';
import { DCAPISession } from '@/lib/openid-flow/platforms/dc-api';
import type { OIDFlowCallbackURL } from '@/lib/openid-flow/types/OIDFlowTypes';
import { translateOIDFlowError } from '@/lib/openid-flow/utils/translateOIDFlowError';
import { sanitizeRedirectUrl } from '@/lib/utils/sanitizeRedirectUrl';
import { useStatusContext } from './useStatusContext';
import { useWalletCore } from './useWalletCore';

const errors = new Map([
	['no_match', 'NO_MATCHING_CREDENTIALS'],
	['vp_formats_not_supported', 'NO_MATCHING_CREDENTIALS'],
	['insufficient', 'INSUFFICIENT_CREDENTIALS'],
	['wallet_locked', 'WALLET_STATE_UNAVAILABLE'],
	['delivery_failed', 'RESPONSE_ERROR'],
	['invalid_request_uri', 'INVALID_REQUEST'],
	['invalid_request_uri_method', 'INVALID_REQUEST'],
	['invalid_request_object', 'INVALID_REQUEST'],
]);

export default function useOID4VPFlow(callback: OIDFlowCallbackURL, finish: () => void): PresentCredentialsFlowView {
	const wallet = useWalletCore();
	const { type, url: { href } } = callback;
	const { blockUpdates } = useStatusContext();
	const [view, setView] = useState<PresentCredentialsFlowView>({ status: 'loading' });
	const owner = useRef(wallet);
	const latest = useRef({ finish, blockUpdates });
	latest.current = { finish, blockUpdates };

	useEffect(() => {
		// Never replay a one-use request on the next unlocked wallet.
		if (owner.current && wallet !== owner.current) return latest.current.finish();
		if (!wallet) return;
		owner.current = wallet;
		const controller = new AbortController();
		const { signal } = controller;
		const session = type === 'dc_api_request' ? new DCAPISession(new URL(href)) : undefined;

		const t = i18n.getFixedT(null);

		function close(redirectUri?: string) {
			if (signal.aborted) return;
			session?.close();
			controller.abort();
			if (redirectUri) window.location.href = redirectUri;
			else latest.current.finish();
		}

		async function ask<T>(render: (answer: (value: T) => void) => PresentCredentialsFlowView) {
			const answer = await abortable(signal, () => new Promise<T>(resolve => setView(render(resolve))));
			signal.throwIfAborted();
			setView({ status: 'loading' });
			return answer;
		}

		function message(reason: string) {
			const code = errors.get(reason) ?? reason;
			return translateOIDFlowError(t, new OIDFlowError({ code, message: code }), 'vpFlowError');
		}

		function fail(reason: ReturnType<typeof message> | string, redirectUri?: string) {
			const copy = typeof reason === 'string'
				? { title: t('openIdCallback.vpFlowError.title'), description: reason }
				: reason;
			setView({ status: 'error', state: { ...copy, redirectUri, onClose: () => close(redirectUri) } });
		}

		// Let Strict Mode dispose its first mount before touching the one-use link.
		queueMicrotask(async () => {
			if (signal.aborted) return;
			const { blockUpdates } = latest.current;
			const release = blockUpdates('oid4vp-flow');
			signal.addEventListener('abort', release, { once: true });
			try {
				window.history.replaceState(window.history.state, '', window.location.pathname);
				if (!session && !ALLOWED_TRANSPORTS.length) return fail(t('openIdCallback.vpFlowError.transportDisabled'));
				// Only a platform-owned picker can override this review's language.
				if (session) {
					const companion = window.WalletCompanion as { getUILanguage?(): Promise<string | undefined> } | undefined;
					const language = getLanguage(window.opener
						? await companion?.getUILanguage?.().catch(() => undefined)
						: window.nativeWrapper?.getDcApiLanguage?.());
					signal.throwIfAborted();
					const previous = i18n.language;
					if (language && language !== previous && i18n.hasResourceBundle(language, 'translation')) {
						signal.addEventListener('abort', () => void i18n.changeLanguage(previous), { once: true });
						await i18n.changeLanguage(language);
					}
				}
				const request = session ? await session.initialize(signal) : href;
				signal.throwIfAborted();
				let verifierName = '';
				let withheld: string | undefined;
				const result = await wallet.present(request, {
					signal,
					pickerRows: session?.pickerRows,
					deliver: session && (response => session.respond(response)),
					review: async screen => {
						const { name, client_name, domain, id } = screen.verifier;
						const label = name ?? client_name;
						verifierName = (typeof label === 'string' ? label : label?.text) || domain || id;
						const choice = await ask<ReviewChoice | null>(answer => ({
							status: 'request', request: screen, dcApi: !!session, strongAuthentication: wallet.strongAuthentication,
							onAccept: answer, onDecline: () => answer(null),
						}));
						if (choice && !signal.aborted) setView({ status: 'sharing', messages: [t('presentCredentialsFlow.sharing.sending')] });
						return choice;
					},
					heldError: async ({ error, recipient }) => {
						const origin = typeof request === 'string' ? undefined : request.verifiedOrigin;
						const host = recipient.kind === 'dc_api' ? origin : recipient.host;
						if (!host || recipient.kind === 'unverified') {
							withheld = error;
							return { act: 'dismiss' };
						}
						const act = await ask<Act>(onClose => ({
							status: 'held-error', ...message(error), error, recipient: host, onClose,
						}));
						return { act };
					},
				});
				signal.throwIfAborted();
				const { delivery } = result;
				if (delivery.channel === 'dc_api') return session ? close() : fail(t('openIdCallback.vpFlowError.dcApiFailed'));
				if (delivery.channel === 'invalid_answer') return fail(t('openIdCallback.vpFlowError.invalidAnswer'));
				if (withheld) return fail(message(withheld));
				let redirectUri: string | undefined;
				if (delivery.channel === 'redirect' && !session) {
					try { redirectUri = sanitizeRedirectUrl(delivery.uri); } catch { /* Ignore invalid return links. */ }
				}
				if (result.status === 'cancelled') return redirectUri ? fail(message('USER_CANCELLED'), redirectUri) : close();
				if (result.status === 'refused') {
					let reason = result.reason ?? 'INVALID_REQUEST';
					if (result.rule === 'authenticate.a6') reason = 'UNTRUSTED_VERIFIER';
					if (result.rule === 'unmet' && !verifierName) reason = 'no_match';
					return fail(message(reason), redirectUri);
				}
				if (session) return fail(t('openIdCallback.vpFlowError.deliveryUnknown'));
				const warning = result.historyWarning ? t('openIdCallback.vpFlowError.historyFailed') : undefined;
				setView({ status: 'shared', result: { verifierName, redirectUri, warning }, onClose: () => close(redirectUri) });
			} catch (error) {
				if (signal.aborted) return;
				const code = error?.code;
				if (code === 'delivery_unknown') return fail(t('openIdCallback.vpFlowError.deliveryUnknown'));
				if (session && (!code || code === 'delivery_failed')) return fail(t('openIdCallback.vpFlowError.dcApiFailed'));
				fail(message(typeof code === 'string' ? code : 'FLOW_ERROR'));
			} finally {
				signal.removeEventListener('abort', release);
				if (!signal.aborted) release();
			}
		});
		return () => controller.abort();
	}, [wallet, href, type]);
	return wallet === owner.current ? view : { status: 'loading' };
}
