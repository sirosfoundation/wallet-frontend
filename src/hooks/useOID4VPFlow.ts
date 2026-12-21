// Copyright 2026 SIROS Foundation. BSD 2-Clause License.
import { useContext, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Act, ReviewChoice, ReviewScreen } from '@sirosfoundation/siros-wallet-core';
import { DIRECT_TRANSPORT_ALLOWED } from '@/config';
import SessionContext from '@/context/SessionContext';
import { DCAPISession } from '@/lib/openid-flow/platforms/dc-api';
import type { OIDFlowCallbackURL } from '@/lib/openid-flow/types/OIDFlowTypes';
import { sanitizeRedirectUrl } from '@/lib/utils/sanitizeRedirectUrl';
import { walletAuthentication } from '@/lib/wallet-core/authentication';
import { savePresentation } from '@/lib/wallet-core/history';
import { walletNetwork } from '@/lib/wallet-core/network';
import { browserProofs } from '@/lib/wallet-core/proofs';
import { present } from '@/lib/wallet-core/present';
import type { PresentationCapabilities } from '@/context/OpenID4VPContext';
import useErrorDialog from './useErrorDialog';
import { useStatusContext } from './useStatusContext';
import { useWalletInventory } from './useWalletInventory';
import { useWscdManagerClient } from './useWscdManagerClient';

type Prompt =
	| { screen: ReviewScreen; onClose(choice: ReviewChoice | null): void }
	| { recipient: string; error: string; onClose(act: Act): void };

/** A callback belongs to one unlocked account, even if the session changes while reviewing. */
export default function useOID4VPFlow(
	callback: OIDFlowCallbackURL, finish: () => void, { openProofs, authenticate }: PresentationCapabilities = {},
) {
	const session = useContext(SessionContext);
	const keys = useWscdManagerClient();
	const inventory = useWalletInventory();
	const { blockUpdates } = useStatusContext();
	const { displayError } = useErrorDialog();
	const { t } = useTranslation();
	const [prompt, setPrompt] = useState<Prompt>();
	const account = session.keystore?.isOpen() ? session.keystore.getUserHandleB64u() : null;
	const owner = useRef(account);
	const started = useRef(false);
	const ready = !!keys && !!account && !!session.keystore.getCalculatedWalletState();
	const current = useRef({ session, keys, inventory, blockUpdates, displayError, finish, t });
	current.current = { session, keys, inventory, blockUpdates, displayError, finish, t };

	useEffect(() => {
		if (started.current || !account || account !== owner.current) {
			current.current.finish();
			return;
		}
		if (!ready) return;
		const controller = new AbortController();
		const { signal } = controller;

		function ask<T>(render: (close: (answer: T) => void) => Prompt) {
			signal.throwIfAborted();
			return new Promise<T>((resolve, reject) => {
				const abort = () => reject(signal.reason);
				signal.addEventListener('abort', abort, { once: true });
				let closed = false;
				setPrompt(render(answer => {
					if (closed || signal.aborted) return;
					closed = true;
					signal.removeEventListener('abort', abort);
					setPrompt(undefined);
					resolve(answer);
				}));
			});
		}

		async function run() {
			const { session, keys, inventory } = current.current;
			if (!keys) throw new Error('Keys unavailable');
			const { type, url } = callback;
			window.history.replaceState(window.history.state, '', window.location.pathname);
			// QR and link responses require the wallet's network port. A companion
			// can exchange an inline request and response entirely via postMessage.
			if (type === 'presentation_request' && !DIRECT_TRANSPORT_ALLOWED) {
				const { t, displayError, finish } = current.current;
				displayError({
					title: t('openIdCallback.vpFlowError.title'),
					description: t('openIdCallback.vpFlowError.transportDisabled'),
					onClose: finish,
				});
				return;
			}
			const companion = type === 'dc_api_request' ? new DCAPISession(url) : undefined;
			const request = companion ? await companion.initialize(signal) : url.href;
			signal.throwIfAborted();
			const result = await present(await inventory(), request, {
				...walletNetwork(session, signal),
				keys, signal, openProofs: openProofs ?? browserProofs(() => current.current.session.keystore),
				review: screen => ask<ReviewChoice | null>(onClose => ({ screen, onClose })),
				authenticate: walletAuthentication(() => current.current.session.keystore, signal, authenticate),
				heldError: async ({ error, recipient }) => {
					const host = recipient.kind === 'dc_api'
						? (typeof request === 'string' ? '' : request.verifiedOrigin)
						: recipient.host;
					if (!host || recipient.kind === 'unverified') return { act: 'dismiss' };
					return { act: await ask<Act>(onClose => ({ error, recipient: host, onClose })) };
				},
				save: (audience, selected, check) => savePresentation(current.current.session, audience, selected, check),
			});
			signal.throwIfAborted();
			const { delivery } = result;
			if (delivery.channel === 'dc_api' && companion) return companion.respond(delivery.response);
			if (delivery.channel === 'redirect' && !companion) {
				window.location.href = sanitizeRedirectUrl(delivery.uri);
				return;
			}
			if (delivery.channel === 'invalid_answer' || (result.status === 'refused' && delivery.channel !== 'posted') ||
				(result.status === 'presented' && (delivery.channel !== 'posted' || companion))) {
				throw new Error('Presentation unavailable');
			}
			if (companion) window.close();
			current.current.finish();
		}

		// Defer until React has disposed of its development-only first mount.
		queueMicrotask(() => {
			if (signal.aborted) return;
			started.current = true;
			const release = current.current.blockUpdates('oid4vp-flow');
			void run().catch(() => {
				if (signal.aborted) return;
				const { t, displayError, finish } = current.current;
				displayError({
					title: t('openIdCallback.vpFlowError.title'),
					description: t('openIdCallback.vpFlowError.description'),
					onClose: finish,
				});
			}).finally(release);
		});
		return () => controller.abort();
	}, [account, ready, callback, openProofs, authenticate]);
	return account === owner.current && ready ? prompt : undefined;
}
