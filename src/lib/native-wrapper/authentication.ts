import type { AuthenticationResult } from '@sirosfoundation/siros-wallet-core';
import { createDeferred } from '@/lib/utils/createDeferred';

declare global {
	interface Window {
		/** Installed by Android WebView only for the configured wallet origin. */
		sirosStrongAuthentication?: Pick<MessagePort, 'postMessage' | 'addEventListener' | 'removeEventListener'>;
	}
}

export function androidAuthentication() {
	const bridge = window.nativeWrapper && window.top === window && window.sirosStrongAuthentication;
	if (!bridge) return;

	return async (signal: AbortSignal, disclosure?: { host: string; summary: string; unregistered: boolean }) => {
		signal.throwIfAborted();
		const id = crypto.randomUUID();
		const { promise, resolve } = createDeferred<AuthenticationResult | null>();
		function cancel() {
			resolve(null);
			bridge.postMessage(JSON.stringify({ id, cancel: true }));
		}
		function receive(event: MessageEvent) {
			try {
				const reply = JSON.parse(event.data);
				if (reply.id !== id) return;
				// The compact disclosure prompt verifies only the biometric.
				// Neither callback specifies the lock method or biometric modality.
				resolve(reply.status === 'verified' && Number.isSafeInteger(reply.completed_at) ? {
					completed_at: reply.completed_at, factors: [
						...(!disclosure ? [{ category: 'knowledge', method: 'unknown' } as const] : []),
						{ category: 'inherence', modality: 'unknown', external_sensor: false, isolation: 'unreported', attack_detection: 'unreported' },
					],
				} : null);
			} catch { resolve(null); }
		}
		bridge.addEventListener('message', receive);
		const timeout = window.setTimeout(cancel, 125_000);
		signal.addEventListener('abort', cancel);
		try {
			bridge.postMessage(JSON.stringify({ id, disclosure }));
			return await promise;
		} finally {
			clearTimeout(timeout);
			signal.removeEventListener('abort', cancel);
			bridge.removeEventListener('message', receive);
		}
	};
}
