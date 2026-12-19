import init, {
	TrustedPasskeyChain,
	SessionKeys,
	SessionPermit,
	encryptForAccountRecipients,
} from '@sirosfoundation/wallet-private-data';
import {
	ChainInfo,
	SerializedWorkerError,
	WorkerErrorCode,
	WorkerHandlerMap,
	WorkerMessage,
	WorkerMessageOf,
	WorkerResultOf,
} from './types';
import { byteArrayEquals } from '../utils';
import { WorkerError } from './resources';
import { PrivateDataLocalStore } from './PrivateDataLocalStore';

// =============================================================================
// Worker state
// =============================================================================

let poisoned: boolean = false;

let chain: TrustedPasskeyChain | null = null;
let currentCredentialId: Uint8Array | null = null;
let currentUserId: string | null = null;
let sessionKeys: SessionKeys | null = null;
let sessionPermit: SessionPermit | null = null;
let sessionExpiresAt: number | null = null;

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
	'chain.deauthorize': chainDeauthorizeHandler,
	'chain.unverified_passkeys': chainUnverifiedPasskeysHandler,
	'chain.next_step_add': chainNextStepAddHandler,
	'chain.next_step_remove': chainNextStepRemoveHandler,
	'chain.append': chainAppendHandler,
	'chain.forget': chainForgetHandler,
	'session.create': sessionCreateHandler,
	'session.restore_keys': sessionRestoreKeysHandler,
	encrypt: encryptHandler,
	decrypt: decryptHandler,
	sign_data: signDataHandler,
	verify_data: verifyDataHandler,
	reset: resetHandler,
};

let queue: Promise<void> = Promise.resolve();

globalThis.onmessage = ({ data }: MessageEvent<WorkerMessage>) => {
	queue = queue.then(() => handleMessage(data));
};

async function handleMessage(data: WorkerMessage) {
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
}

// =============================================================================
// Handlers
// =============================================================================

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

	return chainInfo(chain);
}

async function chainLoadHandler({
	steps,
	userId,
	credentialId,
	prfOutput,
	remembered,
}: WorkerMessageOf<'chain.load'>): Promise<WorkerResultOf<'chain.load'>> {
	const loaded = await TrustedPasskeyChain.load(
		steps ?? await readSteps(userId),
		credentialId,
		prfOutput,
		remembered,
	);
	chain?.free();
	chain = loaded;

	currentCredentialId = credentialId;
	currentUserId = userId;
	await writeSteps(userId, chain);

	return chainInfo(chain);
}

async function chainReloadHandler({
	steps,
	userId,
	credentialId,
	remembered,
}: WorkerMessageOf<'chain.reload'>): Promise<WorkerResultOf<'chain.reload'>> {
	const loaded = await TrustedPasskeyChain.reload(
		steps ?? await readSteps(userId),
		credentialId,
		remembered,
	);
	chain?.free();
	chain = loaded;
	currentCredentialId = null;
	currentUserId = userId;
	await writeSteps(userId, chain);

	return chainInfo(chain);
}

async function chainDeauthorizeHandler({
	credentialId,
}: WorkerMessageOf<'chain.deauthorize'>): Promise<
	WorkerResultOf<'chain.deauthorize'>
> {
	if (!chain) throw new WorkerError('no_chain', 'No chain');

	const reloaded = await TrustedPasskeyChain.reload(
		chain.steps(),
		credentialId,
		chain.headHash(),
	);
	chain.free();
	chain = reloaded;
	currentCredentialId = null;

	return chainInfo(chain);
}

async function chainUnverifiedPasskeysHandler({
	steps,
	userId,
}: WorkerMessageOf<'chain.unverified_passkeys'>): Promise<
	WorkerResultOf<'chain.unverified_passkeys'>
> {
	const source = steps ?? await readSteps(userId);
	return TrustedPasskeyChain.unverifiedPasskeys(source).map((up) => {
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
	if (currentUserId) await writeSteps(currentUserId, chain);

	return chainInfo(chain);
}

async function chainForgetHandler({
	userId,
}: WorkerMessageOf<'chain.forget'>): Promise<WorkerResultOf<'chain.forget'>> {
	await deleteSteps(userId);
}

async function sessionCreateHandler({
	userId,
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

	// A chain made at signup gets its userId, and is first cached, here.
	currentUserId = userId;
	await writeSteps(userId, chain);

	sessionKeys?.free();
	sessionKeys = null;
	sessionPermit?.free();
	sessionPermit = null;
	sessionExpiresAt = null;

	sessionKeys = await SessionKeys.generate();
	sessionPermit = await SessionPermit.create(chain, sessionKeys, validForSecs);
	sessionExpiresAt = await permitExpiresAt(sessionPermit, chain);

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
	sessionExpiresAt = null;

	const keys = await SessionKeys.fromBytes(keysBytes);
	const permit = SessionPermit.fromBytes(permitBytes);

	try {
		if (!permit.matches(keys)) {
			throw new WorkerError('invalid_permit', 'Invalid session permit');
		}

		const expiresAt = await permitExpiresAt(permit, chain);

		sessionKeys = keys;
		sessionPermit = permit;
		sessionExpiresAt = expiresAt;
	} catch (err) {
		keys?.free();
		permit?.free();

		throw err;
	}

	return true;
}

async function encryptHandler({
	permits,
	plaintext,
	externalAad,
}: WorkerMessageOf<'encrypt'>): Promise<WorkerResultOf<'encrypt'>> {
	if (!chain) throw new WorkerError('no_chain', 'No chain');
	if (sessionExpiresAt !== null && sessionExpiresAt * 1000 <= Date.now()) {
		throw new WorkerError('permit_expired', 'Session permit expired');
	}

	const result = await encryptForAccountRecipients(
		chain,
		permits,
		plaintext,
		externalAad,
	);

	return result;
}

async function decryptHandler({
	ciphertext,
	externalAad,
}: WorkerMessageOf<'decrypt'>): Promise<WorkerResultOf<'decrypt'>> {
	if (sessionKeys && sessionPermit) {
		try {
			return await sessionKeys.decrypt(
				ciphertext,
				sessionPermit.hash(),
				externalAad,
			);
		} catch (err) {
			if (err instanceof WebAssembly.RuntimeError) throw err;
			// Not a recipient yet: the passkey-unlocked chain may still be.
		}
	}

	if (chain) {
		try {
			return await chain.decrypt(ciphertext, externalAad);
		} catch (err) {
			if (err instanceof WebAssembly.RuntimeError) throw err;
		}
	}

	// The lib has no distinct code for "not a recipient", so every failure
	// to open is reported as this one.
	throw new WorkerError('cannot_decrypt', 'No key here can decrypt this');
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
	data: dataToVerify,
	signature,
}: WorkerMessageOf<'verify_data'>): Promise<WorkerResultOf<'verify_data'>> {
	if (!chain) throw new WorkerError('no_chain', 'No chain');

	const permitObj = SessionPermit.fromBytes(permit);

	try {
		const result = await permitObj.verifyData(
			chain,
			dataToVerify,
			signature,
		);

		const plain = {
			stepHash: result.stepHash,
			credentialId: result.credentialId,
			publicSigningKey: result.publicSigningKey,
			publicRecipientKey: result.publicRecipientKey,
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
	currentUserId = null;
	sessionKeys?.free();
	sessionKeys = null;
	sessionPermit?.free();
	sessionPermit = null;
	sessionExpiresAt = null;
	return true;
}

// =============================================================================
// Utils
// =============================================================================

async function permitExpiresAt(
	permit: SessionPermit,
	chain: TrustedPasskeyChain,
): Promise<number> {
	const data = await permit.verifySelf(chain, chain.headHash());
	const expiresAt = data.expiresAt;
	data.free();

	return expiresAt;
}

function chainInfo(chain: TrustedPasskeyChain): ChainInfo {
	const [firstStep] = chain.steps();

	return {
		headHash: chain.headHash(),
		trustedPasskeys: chain.trustedPasskeys().map((tp) => {
			const plain = {
				credentialId: tp.credentialId,
				recipientKey: tp.recipientKey,
				prfInput: tp.prfInput,
			};
			tp.free();
			return plain;
		}),
		firstStep,
	};
}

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

// =============================================================================
// Chain cache
// =============================================================================

/**
 * Only steps this worker has accepted are written, and every read is
 * checked again against the remembered head, so a tampered cache is refused
 * like a tampered server.
 */
let openedStore: PrivateDataLocalStore | null = null;

async function readSteps(userId: string): Promise<Uint8Array[]> {
	const store = await openLocalStore();
	const steps = await store.readChain(userId);
	if (!steps) throw new WorkerError('no_cached_chain', 'No cached chain');

	return steps;
}

async function writeSteps(userId: string, chain: TrustedPasskeyChain) {
	const store = await openLocalStore();
	await store.writeChain(userId, chain.steps());
}

async function deleteSteps(userId: string) {
	const store = await openLocalStore();
	await store.forgetUser(userId);
}

async function openLocalStore(): Promise<PrivateDataLocalStore> {
	openedStore ??= await PrivateDataLocalStore.open(indexedDB);

	return openedStore;
}
