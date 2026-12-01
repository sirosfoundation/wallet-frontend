import init, {
	TrustedPasskeyChain,
	SessionKeys,
	SessionPermit,
	wrapKeyForAccountRecipients,
} from '@sirosfoundation/wallet-private-data';
import {
	SerializedWorkerError,
	WorkerErrorCode,
	WorkerHandlerMap,
	WorkerMessage,
	WorkerMessageOf,
	WorkerResultOf,
} from './types';
import { byteArrayEquals } from '../utils';
import { WorkerError } from './resources';

// =============================================================================
// Worker state
// =============================================================================

let poisoned: boolean = false;

let chain: TrustedPasskeyChain | null = null;
let currentCredentialId: Uint8Array | null = null;
let sessionKeys: SessionKeys | null = null;
let sessionPermit: SessionPermit | null = null;

const ready = (async () => {
	try {
		await init();
	} catch (err) {
		throw new WorkerError(
			'wasm_init_failed',
			err instanceof Error ? err.message : String(err),
		);
	}
})();

const HANDLER_MAP: WorkerHandlerMap = {
	ping: pingHandler,
	'chain.create': chainCreateHandler,
	'chain.load': chainLoadHandler,
	'chain.reload': chainReloadHandler,
	'chain.unverified_passkeys': chainUnverifiedPasskeysHandler,
	'chain.next_step_add': chainNextStepAddHandler,
	'chain.next_step_remove': chainNextStepRemoveHandler,
	'chain.append': chainAppendHandler,
	'session.create': sessionCreateHandler,
	'session.restore_keys': sessionRestoreKeysHandler,
	wrap_key: wrapKeyHandler,
	unwrap_key: unwrapKeyHandler,
	sign_data: signDataHandler,
	verify_data: verifyDataHandler,
	reset: resetHandler,
};

globalThis.onmessage = async ({ data }: MessageEvent<WorkerMessage>) => {
	try {
		if (poisoned) throw new WorkerError('wasm_panic', 'Worker poisoned');

		await ready;

		const result = await handlerDispatch(data);
		globalThis.postMessage({ id: data.id, result });
	} catch (err) {
		if (err instanceof WebAssembly.RuntimeError) poisoned = true;

		const error: SerializedWorkerError = {
			code: errorCode(err),
			message: err instanceof Error ? err.message : String(err),
		};
		globalThis.postMessage({ id: data.id, error });
	}
};

// =============================================================================
// Handlers
// =============================================================================

/**
 * Lib errors carry their own `code`. Panics and wasm-bindgen glue errors
 * don't, so they're classified here.
 */
function errorCode(err: unknown): WorkerErrorCode {
	const code = (err as { code?: unknown })?.code;
	if (typeof code === 'string') return code as WorkerErrorCode;
	if (err instanceof WebAssembly.RuntimeError) return 'wasm_panic';
	return 'unknown';
}

async function handlerDispatch<A extends WorkerMessage['action']>(
	data: WorkerMessage & { action: A },
): Promise<WorkerResultOf<A>> {
	const handler = HANDLER_MAP[data.action] as (
		msg: WorkerMessage & { action: A },
	) => Promise<WorkerResultOf<A>>;

	return handler(data);
}

async function pingHandler(
	_: WorkerMessageOf<'ping'>,
): Promise<WorkerResultOf<'ping'>> {
	return true;
}

async function chainCreateHandler({
	credentialId,
	prfInput,
	prfOutput,
}: WorkerMessageOf<'chain.create'>): Promise<WorkerResultOf<'chain.create'>> {
	if (chain instanceof TrustedPasskeyChain)
		throw new WorkerError('chain_exists', 'Chain already exists');

	chain = await TrustedPasskeyChain.create(credentialId, prfInput, prfOutput);
	currentCredentialId = credentialId;

	const firstStep = chain.steps()[0];

	const headHash = chain.headHash();

	const trustedPasskeys = chain.trustedPasskeys().map((tp) => {
		const plain = {
			credentialId: tp.credentialId,
			ecdhPublicKey: tp.ecdhPublicKey,
			prfInput: tp.prfInput,
		};
		tp.free();
		return plain;
	});

	return { headHash, firstStep, trustedPasskeys };
}

async function chainLoadHandler({
	steps,
	credentialId,
	prfOutput,
	remembered,
}: WorkerMessageOf<'chain.load'>): Promise<WorkerResultOf<'chain.load'>> {
	if (chain) throw new WorkerError('chain_exists', 'Chain exists');

	chain = await TrustedPasskeyChain.load(
		steps,
		credentialId,
		prfOutput,
		remembered,
	);
	currentCredentialId = credentialId;

	const headHash = chain.headHash();

	const trustedPasskeys = chain.trustedPasskeys().map((tp) => {
		const plain = {
			credentialId: tp.credentialId,
			ecdhPublicKey: tp.ecdhPublicKey,
			prfInput: tp.prfInput,
		};
		tp.free();
		return plain;
	});

	return { headHash, trustedPasskeys };
}

async function chainReloadHandler({
	steps,
	credentialId,
	remembered,
}: WorkerMessageOf<'chain.reload'>): Promise<WorkerResultOf<'chain.reload'>> {
	if (chain) throw new WorkerError('chain_exists', 'Chain exists');

	currentCredentialId = null;

	chain = await TrustedPasskeyChain.reload(steps, credentialId, remembered);

	const headHash = chain.headHash();

	const trustedPasskeys = chain.trustedPasskeys().map((tp) => {
		const plain = {
			credentialId: tp.credentialId,
			ecdhPublicKey: tp.ecdhPublicKey,
			prfInput: tp.prfInput,
		};
		tp.free();
		return plain;
	});

	return { headHash, trustedPasskeys };
}

async function chainUnverifiedPasskeysHandler({
	steps,
}: WorkerMessageOf<'chain.unverified_passkeys'>): Promise<
	WorkerResultOf<'chain.unverified_passkeys'>
> {
	return TrustedPasskeyChain.unverifiedPasskeys(steps).map((up) => {
		const plain = { credentialId: up.credentialId, prfInput: up.prfInput };
		up.free();
		return plain;
	});
}

async function chainNextStepAddHandler({
	credentialId,
	prfInput,
	prfOutput,
}: WorkerMessageOf<'chain.next_step_add'>): Promise<
	WorkerResultOf<'chain.next_step_add'>
> {
	if (!chain) throw new WorkerError('no_chain', 'No chain');

	const step = await chain.createNextStepAddingPasskey(
		credentialId,
		prfInput,
		prfOutput,
	);

	return step;
}

async function chainNextStepRemoveHandler({
	credentialId,
}: WorkerMessageOf<'chain.next_step_remove'>): Promise<
	WorkerResultOf<'chain.next_step_remove'>
> {
	if (!chain) throw new WorkerError('no_chain', 'No chain');

	const step = await chain.createNextStepRemovingPasskey(credentialId);

	return step;
}

async function chainAppendHandler({
	step,
}: WorkerMessageOf<'chain.append'>): Promise<WorkerResultOf<'chain.append'>> {
	if (!chain) throw new WorkerError('no_chain', 'No chain');

	await chain.append(step);

	return {
		headHash: chain.headHash(),
		trustedPasskeys: chain.trustedPasskeys().map((tp) => {
			const plain = {
				credentialId: tp.credentialId,
				ecdhPublicKey: tp.ecdhPublicKey,
				prfInput: tp.prfInput,
			};
			tp.free();
			return plain;
		}),
	}
}

async function sessionCreateHandler({
	credentialId,
	validForSecs,
}: WorkerMessageOf<'session.create'>): Promise<
	WorkerResultOf<'session.create'>
> {
	if (!chain) throw new WorkerError('no_chain', 'No chain');
	if (
		!currentCredentialId ||
		!byteArrayEquals(currentCredentialId, credentialId)
	) {
		throw new WorkerError('chain_mismatch', 'Chain belongs to another passkey');
	}

	sessionKeys?.free();
	sessionKeys = null;
	sessionPermit?.free();
	sessionPermit = null;

	sessionKeys = await SessionKeys.generate();
	sessionPermit = await SessionPermit.create(chain, sessionKeys, validForSecs);

	return {
		keys: sessionKeys.toBytes(),
		permit: sessionPermit.toBytes(),
		permitHash: sessionPermit.hash(),
	};
}

async function sessionRestoreKeysHandler({
	keys: keysBytes,
	permit: permitBytes,
}: WorkerMessageOf<'session.restore_keys'>): Promise<
	WorkerResultOf<'session.restore_keys'>
> {
	if (!chain) throw new WorkerError('no_chain', 'No chain');
	sessionKeys?.free();
	sessionKeys = null;
	sessionPermit?.free();
	sessionPermit = null;

	const keys = await SessionKeys.fromBytes(keysBytes);
	const permit = SessionPermit.fromBytes(permitBytes);

	try {
		if (!permit.matches(keys)) {
			throw new WorkerError('invalid_permit', 'Invalid session permit');
		}

		await permit.verifySelf(chain, chain.headHash());

		sessionKeys = keys;
		sessionPermit = permit;
	} catch (err) {
		keys?.free();
		permit?.free();

		throw err;
	}

	return true;
}

async function wrapKeyHandler({
	contentKey,
	permits,
}: WorkerMessageOf<'wrap_key'>): Promise<WorkerResultOf<'wrap_key'>> {
	if (!chain) throw new WorkerError('no_chain', 'No chain');

	const result = await wrapKeyForAccountRecipients(chain, permits, contentKey);

	const ephemeralPublicKey = result.ephemeralPublicKey;

	const wrappedPasskeys = result.wrappedPasskeys.map((w) => {
		const plain = { credentialId: w.credentialId, wrappedKey: w.wrappedKey };
		w.free();
		return plain;
	});

	const wrappedPermits = result.wrappedPermits.map((w) => {
		const plain = { wrappedKey: w.wrappedKey, permitHash: w.permitHash };
		w.free();
		return plain;
	});

	result.free();

	return { ephemeralPublicKey, wrappedPasskeys, wrappedPermits };
}

async function unwrapKeyHandler({
	wrappedKeys,
}: WorkerMessageOf<'unwrap_key'>): Promise<WorkerResultOf<'unwrap_key'>> {
	if (sessionKeys && sessionPermit) {
		const hash = sessionPermit.hash();
		const wrappedPermit = wrappedKeys.wrappedPermits.find((wrapped) =>
			byteArrayEquals(wrapped.permitHash, hash),
		);

		if (wrappedPermit) {
			return await sessionKeys.unwrapKey(
				wrappedKeys.ephemeralPublicKey,
				wrappedPermit.wrappedKey,
			);
		}
	}

	if (chain && currentCredentialId) {
		const wrappedPasskey = wrappedKeys.wrappedPasskeys.find((wrapped) =>
			byteArrayEquals(wrapped.credentialId, currentCredentialId),
		);

		if (wrappedPasskey) {
			return await chain.unwrapKey(
				wrappedKeys.ephemeralPublicKey,
				wrappedPasskey.wrappedKey,
			);
		}
	}

	throw new WorkerError('no_matching_key', 'No matching wrapped key');
}

async function signDataHandler({
	data: dataToSign,
}: WorkerMessageOf<'sign_data'>): Promise<WorkerResultOf<'sign_data'>> {
	if (!chain) throw new WorkerError('no_chain', 'No chain');
	if (!sessionKeys) throw new WorkerError('no_session', 'No session');
	if (!sessionPermit) throw new WorkerError('no_session', 'No permit');

	const result = await sessionKeys.signData(chain, sessionPermit, dataToSign);

	const signature = result.signature;
	const stepHash = result.stepHash;

	result.free();

	return { signature, stepHash, permit: sessionPermit.toBytes() };
}

async function verifyDataHandler({
	permit,
	stepHash,
	data: dataToVerify,
	signature,
}: WorkerMessageOf<'verify_data'>): Promise<WorkerResultOf<'verify_data'>> {
	if (!chain) throw new WorkerError('no_chain', 'No chain');

	const permitObj = SessionPermit.fromBytes(permit);

	try {
		const result = await permitObj.verifyData(
			chain,
			stepHash,
			dataToVerify,
			signature,
		);

		const plain = {
			credentialId: result.credentialId,
			signingPublicKey: result.signingPublicKey,
			ecdhPublicKey: result.ecdhPublicKey,
			expiresAt: result.expiresAt,
		};

		result.free();

		return plain;
	} finally {
		permitObj.free();
	}
}

async function resetHandler(
	_: WorkerMessageOf<'reset'>,
): Promise<WorkerResultOf<'reset'>> {
	chain?.free();
	chain = null;
	currentCredentialId = null;
	sessionKeys?.free();
	sessionKeys = null;
	sessionPermit?.free();
	sessionPermit = null;
	return true;
}
