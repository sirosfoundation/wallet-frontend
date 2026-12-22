import { WalletPrivateDataErrorCode } from "@sirosfoundation/wallet-private-data";
import type { CurrentSchema } from '@/services/WalletStateSchema';
import type { ChainData, LocalData } from './resources';
import type { ExportedWscdContainer } from '@/lib/wscd-manager';
import type { PrivateDataManager } from './PrivateDataManager';
import type { PrivateDataLocalStore } from './PrivateDataLocalStore';
import type { PrivateDataApiClient } from './PrivateDataApiClient';

export type OnEncrypt = (plaintext: Uint8Array) => Promise<Uint8Array>;

/**
 * Encrypts for this session and the trusted passkeys only.
 */
export type OnEncryptForSession = (
	plaintext: Uint8Array,
) => Promise<Uint8Array>;

export type OnDecrypt = (ciphertext: Uint8Array) => Promise<Uint8Array>;

/**
 * Returns a backend token. `recoverSession` decides whether an ended login
 * session may be recovered interactively.
 */
export type GetAuthToken = (
	options: GetAuthTokenOptions,
) => Promise<string>;

export type GetAuthTokenOptions = {
	recoverSession: boolean,
};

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
		chain?: ChainData,
		userId: string,
		credentialId: Uint8Array,
		prfOutput: Uint8Array,
		remembered?: Uint8Array,
	}
	| {
		action: 'chain.reload',
		chain?: ChainData,
		userId: string,
		credentialId: Uint8Array,
		remembered: Uint8Array,
	}
	| {
		action: 'chain.deauthorize',
		credentialId: Uint8Array,
	}
	| {
		action: 'chain.unverified_passkeys',
		userId: string,
		chain?: ChainData,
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
		passkeyRecords: Uint8Array[],
	}
	| {
		action: 'chain.forget',
		userId: string,
	}
	| {
		action: 'session.create',
		userId: string,
		credentialId: Uint8Array,
		validForSecs: number,
	}
	| {
		action: 'session.restore_keys',
		keys: Uint8Array,
		permit: Uint8Array,
	}
	| {
		action: 'encrypt',
		permits: Uint8Array[],
		plaintext: Uint8Array,
		externalAad: Uint8Array,
	}
	| {
		action: 'decrypt',
		ciphertext: Uint8Array,
		externalAad: Uint8Array,
	}
	| {
		action: 'sign_data',
		data: Uint8Array,
	}
	| {
		action: 'verify_data',
		permit: Uint8Array,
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
		result: ChainInfo & { firstStep: NewChainStep },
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
		result: NewChainStep,
	}
	| {
		action: 'chain.next_step_remove',
		result: NewChainStep,
	}
	| {
		action: 'chain.append',
		result: ChainInfo,
	}
	| {
		action: 'chain.forget',
		result: undefined,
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
		action: 'encrypt',
		result: Uint8Array,
	}
	| {
		action: 'decrypt',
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
}

/**
 * The records of the passkeys the step adds, uploaded with the step. A step
 * removing a passkey adds none.
 */
export type NewChainStep = {
	step: Uint8Array,
	passkeyRecords: Uint8Array[],
}

export type TrustedPasskey = {
	readonly credentialId: Uint8Array,
	readonly recipientKey: Uint8Array,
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
 * What a verified permit says about the session that signed the data.
 */
export type PermitData = {
	stepHash: Uint8Array,
	credentialId: Uint8Array,
	publicSigningKey: Uint8Array,
	publicRecipientKey: Uint8Array,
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
	| 'no_cached_chain'
	| 'no_session'
	| 'active_passkey'
	| 'cannot_decrypt'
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

export type PrivateDataErrorCode =
	| 'not_open'
	| 'not_prepared'
	| 'no_local_data'
	| 'cannot_decrypt'
	| 'no_etag';

export type PrivateDataAction =
	| StoreCredentialsAction
	| { type: 'delete_credential', batchId: number }
	| { type: 'record_presentation', presentations: Presentation[] }
	| {
		type: 'change_settings',
		settings: Partial<CurrentSchema.WalletStateSettings>,
	}
	| { type: 'set_extensions', entries: ExtensionEntry[] }
	| {
		type: 'import_from_wscd_container',
		container: ExportedWscdContainer,
	};

export type StoreCredentialsAction = {
	type: 'store_credentials',
	credentials: IssuedCredential[],
	extensions: ExtensionEntry[],
	replacesBatchId?: number,
}

export type StoreCredentialsOptions = {
	extensions?: ExtensionEntry[],
	replacesBatchId?: number,
}

/**
 * A `null` value deletes the entry.
 */
export type ExtensionEntry = {
	namespace: string,
	key: string,
	value: string | null,
}

export type PrivateDataStoreErrorCode =
	| 'open_failed'
	| 'read_failed'
	| 'write_failed'
	| 'invalid_record';

export type ActivateCreated = (userId: string) => Promise<void>

export type PrivateDataUnlockedState = {
	credentialId: Uint8Array,
}

/**
 * The result of a passkey's PRF extension. Private data receives only this
 * from a passkey ceremony, so that it does not depend on WebAuthn.
 */
export type PasskeyPrf = {
	credentialId: Uint8Array,
	prfInput: Uint8Array,
	prfOutput: Uint8Array,
}

export type IssuedCredential = {
	data: string,
	format: string,
	kid: string,
	batchId: number,
	credentialIssuerIdentifier: string,
	credentialConfigurationId: string,
	instanceId: number,
	credentialId?: number,
}

export type Presentation = {
	transactionId: number,
	data: string,
	usedCredentialIds: number[],
	audience: string,
}

export type PrivateDataOptions = {
	manager: PrivateDataManager,
	localStore: PrivateDataLocalStore,
	apiClient: PrivateDataApiClient,
}

/**
 * The decrypted wallet data of the logged-in user. It is held in memory only,
 * so that it does not outlive the session.
 */
export type PrivateDataSession = {
	userId: string,
	/**
	 * The full event history. It is kept because every action appends to it,
	 * and because merging with another copy requires the events.
	 */
	events: CurrentSchema.WalletStateContainer,
	/**
	 * The result of folding `events`. It is kept so that reads do not fold
	 * the history on every call.
	 */
	state: CurrentSchema.WalletState,
}

/**
 * The backend checks `userId` against the account, so that one user's data
 * cannot be stored for another.
 *
 * @todo Remove with the move to Yrs.
 */
export type EncryptedContainer = {
	userId: string,
	ciphertext: Uint8Array,
}

export type DecryptedLocalData = {
	decrypted: CurrentSchema.WalletStateContainer[],
	unsynced: Uint8Array[],
}

export type PendingActivation = {
	activate: ActivateCreated,
	events: CurrentSchema.WalletStateContainer,
	initialData: Uint8Array,
}

export type RegistrationData = {
	firstStep: NewChainStep,
	initialData: Uint8Array,
}

/**
 * @todo Remove with the move to bundles and snapshots.
 */
export type ServerPrivateData = {
	data: Uint8Array,
	etag: string | null,
}

export type OpenContainersOptions = {
	userId: string,
	serverCopy: Uint8Array | null,
	local: LocalData | null,
	decrypt: OnDecrypt,
	encryptForSession: OnEncryptForSession,
}

export type MergedLocalData = {
	events: CurrentSchema.WalletStateContainer,
	container: Uint8Array,
	pendingUpload: boolean,
	unsynced: Uint8Array[],
}

export type UploadContainersOptions = {
	userId: string,
	apiClient: PrivateDataApiClient,
	local: LocalData,
	events: CurrentSchema.WalletStateContainer,
	decrypt: OnDecrypt,
	encrypt: OnEncrypt,
	encryptForSession: OnEncryptForSession,
}

export type UploadedLocalData = {
	local: LocalData,
	events: CurrentSchema.WalletStateContainer,
}
