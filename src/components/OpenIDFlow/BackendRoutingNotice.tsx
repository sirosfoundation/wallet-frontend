import React from 'react';
import { useTranslation } from 'react-i18next';
import { ShieldCheck } from 'lucide-react';
import { useOIDFlowTransport } from '@/context/OIDFlowTransportContext';

/**
 * A small "where is my data processed" shield, in the spirit of a video app's
 * relay indicator. Rendered inline in the top header, and ONLY while the active
 * engine transport is a backend one (core_remote / websocket) - i.e. when
 * credential data is processed on the server rather than staying in the
 * browser. Nothing shows while the in-browser engine (core_local) is in use.
 *
 * It is a pure visual signal: colour only, no on-screen text (a short label is
 * too easy to misread). Colour never signals danger (no red):
 *   - gray  : backend in regular cloud (what we can prove today)
 *   - yellow: backend in a TEE (confidential computing)
 * There is no TEE/enclave signal from the engine yet, so backends read as
 * regular cloud (gray). Flip `inTee` below once a signal exists - e.g. a config
 * flag the deployment sets, or a 'tee' engine capability.
 *
 * An aria-label (not rendered on screen) keeps it meaningful to screen readers.
 */
const BackendRoutingNotice: React.FC = () => {
	const { engineTransport } = useOIDFlowTransport();
	const { t } = useTranslation();

	const onBackend = engineTransport === 'core_remote' || engineTransport === 'websocket';
	if (!onBackend) return null;

	// TODO: wire to a real TEE signal (deployment config flag or an engine
	// capability). Until then a backend is shown as regular cloud, never as TEE.
	const inTee = false;

	const tone = inTee
		? 'border-amber-500/40 bg-amber-100 text-amber-700 dark:bg-amber-500/20 dark:text-amber-300'
		: 'border-gray-400/40 bg-gray-100 text-gray-600 dark:bg-gray-500/20 dark:text-gray-300';

	const label = inTee
		? t('transportShield.ariaTee', { defaultValue: 'Your data is processed on the server in a secure enclave' })
		: t('transportShield.ariaCloud', { defaultValue: 'Your data is processed on the server' });

	return (
		<span
			role="img"
			aria-label={label}
			className={`inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full border ${tone}`}
		>
			<ShieldCheck className="h-4 w-4" />
		</span>
	);
};

export default BackendRoutingNotice;
