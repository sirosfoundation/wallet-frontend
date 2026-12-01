import { WalletPrivateDataErrorCode } from "@sirosfoundation/wallet-private-data";

/**
 * Messages sent to the TPC worker.
 */
export type WorkerMessage = {
	id?: number;
} & (
	| {
		action: 'ping',
	}
	| {
		action: 'chain.create',
		credentialId: Uint8Array,
		prfInput: Uint8Array,
		prfOutput: Uint8Array,
	}
	| {
		action: 'chain.load',
		steps: Uint8Array[],
		credentialId: Uint8Array,
		prfOutput: Uint8Array,
		remembered?: Uint8Array,
	}
	| {
		action: 'chain.reload',
		steps: Uint8Array[],
		credentialId: Uint8Array,
		remembered: Uint8Array,
	}
	| {
		action: 'chain.deauthorize',
		credentialId: Uint8Array,
	}
	| {
		action: 'chain.unverified_passkeys',
		steps: Uint8Array[],
	}
	| {
		action: 'chain.next_step_add',
		credentialId: Uint8Array,
		prfInput: Uint8Array,
		prfOutput: Uint8Array,
	}
	| {
		action: 'chain.next_step_remove',
		credentialId: Uint8Array,
	}
	| {
		action: 'chain.append',
		step: Uint8Array,
	}
	| {
		action: 'session.create',
		credentialId: Uint8Array,
		validForSecs: number,
	}
	| {
		action: 'session.restore_keys',
		keys: Uint8Array,
		permit: Uint8Array,
	}
	| {
		action: 'wrap_key',
		permits: Uint8Array[],
		contentKey: Uint8Array,
	}
	| {
		action: 'unwrap_key',
		wrappedKeys: WrappedKeys,
	}
	| {
		action: 'sign_data',
		data: Uint8Array,
	}
	| {
		action: 'verify_data',
		permit: Uint8Array,
		stepHash: Uint8Array,
		data: Uint8Array,
		signature: Uint8Array,
	}
	| {
		action: 'reset',
	}
)

/**
 * Responses from the TPC worker, corresponding to {@link WorkerMessage}
 */
export type WorkerResponse = (
	| {
		action: 'ping',
		result: true,
	}
	| {
		action: 'chain.create',
		result: ChainInfo,
	}
	| {
		action: 'chain.load',
		result: ChainInfo,
	}
	| {
		action: 'chain.reload',
		result: ChainInfo,
	}
	| {
		action: 'chain.deauthorize',
		result: ChainInfo,
	}
	| {
		action: 'chain.unverified_passkeys',
		result: UnverifiedPasskey[],
	}
	| {
		action: 'chain.next_step_add',
		result: Uint8Array,
	}
	| {
		action: 'chain.next_step_remove',
		result: Uint8Array,
	}
	| {
		action: 'chain.append',
		result: ChainInfo,
	}
	| {
		action: 'session.create',
		result: {
			keys: Uint8Array,
			permit: Uint8Array,
			permitHash: Uint8Array,
		},
	}
	| {
		action: 'session.restore_keys',
		result: true,
	}
	| {
		action: 'wrap_key',
		result: WrappedKeys,
	}
	| {
		action: 'unwrap_key',
		result: Uint8Array,
	}
	| {
		action: 'sign_data',
		result: {
			signature: Uint8Array,
			stepHash: Uint8Array,
			permit: Uint8Array,
		},
	}
	| {
		action: 'verify_data',
		result: PermitData,
	}
	| {
		action: 'reset',
		result: true,
	}
)

/**
 * The chain's state after it was created or loaded.
 */
export type ChainInfo = {
	headHash: Uint8Array,
	trustedPasskeys: TrustedPasskey[],
	firstStep?: Uint8Array,
}

export type TrustedPasskey = {
	readonly credentialId: Uint8Array,
	readonly ecdhPublicKey: Uint8Array,
	readonly prfInput: Uint8Array,
}

/**
 * Read from raw steps without any checks. Only use it to pick the PRF input
 * for a passkey prompt.
 */
export type UnverifiedPasskey = {
	readonly credentialId: Uint8Array,
	readonly prfInput: Uint8Array,
}

/**
 * The content key, wrapped for every trusted passkey and valid permit.
 */
export type WrappedKeys = {
	ephemeralPublicKey: Uint8Array,
	wrappedPasskeys: WrappedPasskey[],
	wrappedPermits: WrappedPermit[],
}

export type WrappedPasskey = {
	credentialId: Uint8Array,
	wrappedKey: Uint8Array,
}

export type WrappedPermit = {
	permitHash: Uint8Array,
	wrappedKey: Uint8Array,
}

/**
 * What a verified permit says about the session that signed the data.
 */
export type PermitData = {
	credentialId: Uint8Array,
	signingPublicKey: Uint8Array,
	ecdhPublicKey: Uint8Array,
	expiresAt: number,
}

/**
 * Helper to map {@link WorkerMessage} actions to their corresponding
 * {@link WorkerResponse} results.
 */
export type WorkerResultOf<A extends WorkerMessage['action']> =
	Extract<WorkerResponse, { action: A }>['result'];

/**
 * Maps a message action to its type.
 */
export type WorkerMessageOf<A extends WorkerMessage['action']> =
	Extract<WorkerMessage, { action: A }>;

export type WorkerHandlerMap = {
	[A in WorkerMessage['action']]: (
		data: WorkerMessageOf<A>,
	) => Promise<WorkerResultOf<A>>;
};

/**
 * Puts the session back into a fresh worker after a crash, the same way a
 * page reload does.
 */
export type RestoreWorker = (send: SendToWorker) => Promise<void>;

/**
 * Sends a message straight to the worker, without waiting for a restore.
 */
export type SendToWorker = <A extends WorkerMessage['action']>(
	message: WorkerMessageOf<A>,
) => Promise<WorkerResultOf<A>>;

export type WorkerErrorCode =
	| WalletPrivateDataErrorCode
	| 'no_chain'
	| 'chain_mismatch'
	| 'chain_exists'
	| 'no_session'
	| 'no_matching_key'
	| 'wasm_init_failed'
	| 'wasm_panic'
	| 'unknown';

/**
 * A worker error as sent over `postMessage`, which drops an `Error`'s custom
 * fields like `code`.
 */
export type SerializedWorkerError = {
	code: WorkerErrorCode,
	message: string,
}

export type ActivateCreated = (userId: string) => Promise<void>

export type PrivateDataUnlockedState = {
	credentialId: Uint8Array,
}
