// Copyright 2026 SIROS Foundation. BSD 2-Clause License.
import { Declined } from './load';

// This marker exists only in the isolated authorization tab. The originating
// window owns the Rust wallet and the pending grant stays in memory there.
const RETURN_PATH = 'siros.authorization.return';

function isReturn(url: URL, redirect: URL) {
	return url.origin === redirect.origin && url.pathname === redirect.pathname &&
		(url.searchParams.has('code') || url.searchParams.has('error'));
}

/** The parent consumes this tab's exact URL before any ordinary wallet route can handle it. */
export function isAuthorizationReturn() {
	const url = new URL(window.location.href);
	if (!url.searchParams.has('code') && !url.searchParams.has('error')) return false;
	const path = window.sessionStorage.getItem(RETURN_PATH);
	return url.pathname === path;
}

/** Call from a user click. The issuer has no window.opener. Rust validates the full callback. */
export function authorizeInWindow(authorizationUrl: string, redirectUri: string, signal: AbortSignal): Promise<string> {
	return new Promise((resolve, reject) => {
		signal.throwIfAborted();
		const destination = new URL(authorizationUrl);
		const redirect = new URL(redirectUri);
		if (destination.protocol !== 'https:' || destination.username || destination.password ||
			redirect.origin !== window.location.origin || redirect.hash) throw new Declined();
		const child = window.open('about:blank', '_blank', 'popup');
		if (!child) throw new Declined();
		try {
			child.opener = null;
			child.sessionStorage.setItem(RETURN_PATH, redirect.pathname);
			child.location.replace(destination.href);
		} catch {
			child.close();
			throw new Declined();
		}
		const finish = (redirect?: string) => {
			clearInterval(poll);
			clearTimeout(timeout);
			signal.removeEventListener('abort', stop);
			child.close();
			if (redirect) resolve(redirect);
			else reject(new Declined());
		};
		const stop = () => finish();
		const timeout = setTimeout(stop, 5 * 60_000);
		const poll = setInterval(() => {
			if (child.closed) return stop();
			try {
				const url = new URL(child.location.href);
				if (isReturn(url, redirect)) finish(url.href);
			} catch {
				// The separate window is still at the authorization server.
			}
		}, 200);
		signal.addEventListener('abort', stop, { once: true });
	});
}
