import {
	WscdPlugin,
	WscdManagerHosts,
	WscdHostStrength,
	WscdContainer,
} from './resources';
import {
	ClaimPath,
	SessionTranscriptDcApiOptions,
	SessionTranscriptOptions
} from '../verifiable-credentials';
import { JWK } from 'jose';

/**
 * The WSCD Manager Client is the public interface of the WSCD, and contains
 * methods for signing and managing cryptographic operations within the WSCD.
 *
 * Internally, it manages the multiple {@link IWscdManagerHost}'s, who are
 * running the wscd-manager-wasm binary (or, bridging with the system that does),
 * in case of the native wrapper implementation.
 */
export interface IWscdManagerClient extends IWscdOperations {
	/**
	 * Disposes of the WSCD Manager Client, releasing any held
	 * resources and performing necessary cleanup.
	 */
	dispose(): Promise<void>;
}

/**
 * The WSCD Manager Host represents an individual host that runs the
 * wscd-manager-wasm binary (or, bridging with the system that does),
 * and is responsible for handling cryptographic operations and communication.
 */
export interface IWscdManagerHost {
	/**
	 * The unique identifier of the host.
	 */
	readonly id: WscdManagerHosts;
	/**
	 * The strength of the host, used to 'order' hosts by their
	 * inherent security or trust level.
	 */
	readonly strength: WscdHostStrength;
	/**
	 * Available plugins supported by the host.
	 */
	readonly supportedPlugins: ReadonlySet<WscdPlugin>;
	/**
	 * Initialization or setup logic for the host, if any.
	 */
	initialize(): Promise<void>;
	/**
	 * Indicates whether the host is available for use.
	 */
	isAvailable(): Promise<boolean>;
	/**
	 * Indicates whether the host is eligible for this particular operation
	 * or context.
	 */
	isEligible(requirements: WscdEligibilityRequirements): Promise<boolean>;
	/**
	 * Signs the provided data using the specified key identified by
	 * its canonical thumbprint (kid).
	 */
	sign(kid: string, data: Uint8Array): Promise<Uint8Array>;
	/**
	 * Generates new cryptographic key material for `algorithm` within the
	 * host. Returns the canonical thumbprint (kid).
	 */
	generateKey(algorithm: WscdKeyAlgorithm): Promise<string>;
	/**
	 * The JOSE algorithm the key with the given canonical thumbprint (kid)
	 * was generated for.
	 */
	keyAlgorithm(kid: string): Promise<string>;
	/**
	 * Exports the public key for the given canonical thumbprint (kid).
	 */
	exportPublicKey(kid: string): Promise<JWK>;
	/**
	 * Imports a container of cryptographic material into the WSCD manager client.
	 * This typically replaces the current state with the provided container.
	 */
	importContainer(container: WscdContainer): Promise<void>;
	/**
	 * Exports the current container of cryptographic material from the
	 * WSCD manager client.
	 */
	exportContainer(): Promise<WscdContainer>;
	/**
	 * Disposes of the host, releasing any held resources and
	 * performing necessary cleanup.
	 */
	dispose?(): Promise<void>;
}

/**
 * A JOSE algorithm the WSCD generates holder keys for.
 */
export type WscdKeyAlgorithm = 'ES256' | 'ES384';

/**
 * Sign operations. These involve signing data or generating responses that
 * require cryptographic proofs, without new cryptographic material being created.
 */
export interface IWscdSignOperations {
	/**
	 * Sign as SD-JWT presentation.
	 */
	signSdJwtPresentation(request: SignSdJwtPresentationRequest): Promise<string>;
	/**
	 * Sign as VCDM2 presentation.
	 */
	signVcdm2Presentation(request: SignVcdm2PresentationRequest): Promise<string>;
	/**
	 * Sign a `zkp_req` presenter's statement with a credential's device key.
	 *
	 * The other signing operations build what they sign inside the WSCD, which
	 * is the shape to prefer: nothing outside can ask for a signature over
	 * bytes of its own choosing. A zero-knowledge presentation cannot work that
	 * way — the statement is composed by the presenter, from the verifier's
	 * query and the credential, and only its bytes come back out. So this
	 * operation does take bytes, and is named for the one thing it may sign so
	 * that a reader (and a reviewer) can tell it from a general signing oracle.
	 */
	signZkpStatement(request: SignZkpStatementRequest): Promise<Uint8Array>;
	/**
	 * Generate a device response for mDoc.
	 */
	generateDeviceResponse(request: GenerateDeviceResponseRequest): Promise<Uint8Array>;
	/**
	 * Generate a device response for mDoc for the DC API.
	 */
	generateDeviceResponseForDCAPI(request: GenerateDeviceResponseForDCAPIRequest): Promise<Uint8Array>;
	/**
	 * Generate a device response for mDoc with proximity-based authentication.
	 */
	generateDeviceResponseWithProximity(request: GenerateDeviceResponseWithProximityRequest): Promise<Uint8Array>;
}

/**
 * Generate operations. These create new cryptographic material or proofs.
 *
 * They're separated from signing operations, because they (for now)
 * require exporting and saving the wscd container into the keystore/privateData
 * storage.
 */
export interface IWscdGenerateOperations {
	/**
	 * Generates new cryptographic key pairs. Returns the KID's and public keys.
	 */
	generateKeypairs(count: number): Promise<Keypair[]>;
	/**
	 * Generates OpenID4VCI proofs for the given requests. Returns an array of proof strings.
	 */
	generateOpenid4vciProofs(requests: GenerateOpenid4vciProofsRequest[]): Promise<string[]>;
}

/**
 * The set of cryptographic operations that a WSCD can perform.
 *
 * @todo add {@link IWscdGenerateOperations} to the operations set.
 */
export interface IWscdOperations extends IWscdSignOperations, IWscdGenerateOperations {}

export type OperationReturnType<T extends keyof IWscdOperations> =
	ReturnType<IWscdOperations[T]>;

/**
 * The requirements an operation imposes on a host. A host is eligible only if
 * it supports the plugin, can satisfy every auth factor, and provides every
 * platform capability listed here.
 */
export type WscdEligibilityRequirements = {
	/**
	 * The plugin the key was created with
	 */
	plugin: WscdPlugin;
	/**
	 * Auth factors the key requires to be exercised (all must be satisfiable).
	 */
	factors: AuthFactor[];
};

/**
 * An unlock requirement for a key. Which factors apply is determined by the
 * key's plugin and configuration, not by the operation being performed.
 */
export type AuthFactor =
	/**
	 * No user authentication required (e.g. softkey).
	 */
	| { kind: 'none' }
	/**
	 * An OPAQUE PIN entered by the user; the host must expose a UI surface.
	 */
	| { kind: 'opaque-pin' }
	/**
	 * A WebAuthn ceremony bound to a specific relying party. The host can only
	 * satisfy it when its own origin matches this rpId.
	 */
	| { kind: 'webauthn'; rpId: string };

/**
 * Metadata associated with a WSCD key, including its plugin and required
 * authentication factors.
 */
export type WscdKeyMetadata = {
	plugin: WscdPlugin;
	factors: AuthFactor[];
};

/**
 * Request parameters for signing a SD-JWT presentation.
 */
export type SignSdJwtPresentationRequest = {
	nonce: string,
	audience: string,
	verifiableCredential: string,
	transactionDataResponseParams?: {
		transaction_data_hashes: string[],
		transaction_data_hashes_alg: string[]
	}
};

/**
 * Request parameters for signing a `zkp_req` presenter's statement.
 */
export type SignZkpStatementRequest = {
	/** The credential's device key, by its canonical thumbprint. */
	kid: string,
	/** The presenter's `dataToSign`, verbatim. */
	dataToSign: Uint8Array,
};

/**
 * Request parameters for signing a VCDM2 presentation.
 */
export type SignVcdm2PresentationRequest = {
	nonce: string,
	audience: string,
	verifiableCredentials: unknown[],
	transactionDataResponseParams?: {
		transaction_data_hashes: string[],
		transaction_data_hashes_alg: string[]
	}
};

/**
 * Request parameters for generating a device response from a mDoc.
 */
export type GenerateDeviceResponseRequest = {
	credential: string,
	disclosedClaims: ClaimPath[],
	sessionTranscript: SessionTranscriptOptions,
};

/**
 * Request parameters for generating a device response from a mDoc
 * for the DC API.
 */
export type GenerateDeviceResponseForDCAPIRequest = {
	credential: string,
	disclosedClaims: ClaimPath[],
	sessionTranscript: SessionTranscriptDcApiOptions,
};

/**
 * Request parameters for generating a device response from a mDoc
 * with proximity.
 */
export type GenerateDeviceResponseWithProximityRequest = {
	credential: string,
	disclosedClaims: ClaimPath[],
	sessionTranscriptBytes: Uint8Array,
};

/**
 * Request parameters for generating OpenID4VCI proofs.
 */
export type GenerateOpenid4vciProofsRequest = {
	nonce: string;
	audience: string;
	issuer: string;
};

/**
 * KID and public key pair.
 */
export type Keypair = {
	kid: string;
	publicKey: JWK;
};

/**
 * Messages sent to the WSCD worker.
 */
export type WorkerMessage = {
	id?: number;
} & (
	| {
		action: 'ping',
	}
	| {
		action: 'import_container',
		container: Uint8Array,
	}
	| {
		action: 'export_container',
	}
	| {
		action: 'sign_request',
		kid: string,
		data: Uint8Array,
	}
	| {
		action: 'generate_key',
		algorithm: WscdKeyAlgorithm,
	}
	| {
		action: 'key_algorithm',
		kid: string,
	}
	| {
		action: 'export_public_key',
		kid: string,
	}
)

/**
 * Responses from the WSCD worker, corresponding to {@link WorkerMessage}
 */
export type WorkerResponse = {
	id: number;
	error?: string;
} & (
	| {
		action: 'ping',
		result: true;
	}
	| {
		action: 'import_container';
		result: boolean;
	}
	| {
		action: 'export_container';
		result: Uint8Array;
	}
	| {
		action: 'sign_request';
		result: Uint8Array;
	}
	| {
		action: 'generate_key';
		result: string;
	}
	| {
		action: 'key_algorithm';
		result: string;
	}
	| {
		action: 'export_public_key';
		result: JWK;
	}
)

/**
 * Helper to map {@link WorkerMessage} actions to their corresponding
 * {@link WorkerResponse} results.
 */
export type WorkerResult<A extends WorkerMessage['action']> =
	Extract<WorkerResponse, { action: A }>['result'];
