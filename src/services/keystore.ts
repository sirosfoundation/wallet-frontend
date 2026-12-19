import { JWK } from "jose";
import { base58btc } from 'multiformats/bases/base58';
import { varint } from 'multiformats';
import * as KeyDidResolver from 'key-did-resolver'
import { Resolver } from 'did-resolver'
import * as didUtil from "@cef-ebsi/key-did-resolver/dist/util.js";

import * as config from '../config';
import type { DidKeyVersion } from '../config';
import { byteArrayEquals, filterObject, jsonParseTaggedBinary, jsonStringifyTaggedBinary, toBase64Url } from '@/lib/utils';
import { withHintsFromAllowCredentials } from "@/lib/utils/webauthn";
import { CurrentSchema, foldState, SchemaV4 } from "./WalletStateSchema";
import type { UnverifiedPasskey } from "@/lib/private-data";

/**
 * Receives a passkey's PRF output right where it's created, so it never has to
 * leave the keystore any other way.
 */
export type OnPrfOutput = (
	credentialId: Uint8Array,
	prfInput: Uint8Array,
	prfOutput: Uint8Array,
) => Promise<void>;

export type OnEncrypt = (plaintext: Uint8Array) => Promise<Uint8Array>;

/**
 * Encrypts for this session and the trusted passkeys only.
 */
export type OnEncryptForSession = (plaintext: Uint8Array) => Promise<Uint8Array>;

export type OnDecrypt = (ciphertext: Uint8Array) => Promise<Uint8Array>;

type WalletState = CurrentSchema.WalletState;
type WalletStateContainer = CurrentSchema.WalletStateContainer;


const keyDidResolver = KeyDidResolver.getResolver();
const didResolver = new Resolver(keyDidResolver);


/**
 * The passkey chain holds the keys now. The backend's ownership check still
 * reads `prfKeys[].credentialId`, so only that is kept.
 */
export type EncryptedContainer = {
	prfKeys: WebauthnPrfSaltInfo[],
	ciphertext: Uint8Array,
	jwe: string,
}

// Placeholder JWE for now. WILL BE removed once backend doesn't require JWE.
export const PLACEHOLDER_JWE = "place.holder.jwe.until.removed";

export type WebauthnPrfSaltInfo = {
	credentialId: Uint8Array,
	transports?: AuthenticatorTransport[],
	prfSalt: Uint8Array,
}

type PrfExtensionInput = { eval: { first: BufferSource } } | { evalByCredential: PrfEvalByCredential };
type PrfEvalByCredential = { [credentialId: string]: { first: BufferSource } };
type PrfExtensionOutput = { enabled: boolean, results?: { first?: ArrayBuffer } };
type PrfInputs = {
	allowCredentials?: PublicKeyCredentialDescriptor[],
	prfInput: PrfExtensionInput,
};

export function migrateV4PrivateData(privateData: PrivateData): PrivateData {
	return {
		...privateData,
		S: {
			...privateData.S,
			schemaVersion:
				// v1/v2 base states keep their version until folded,
				// relabelling crashes on pending v1/v2 events.
				privateData.S.schemaVersion === 3
					? CurrentSchema.SCHEMA_VERSION
					: privateData.S.schemaVersion,
			credentials: privateData.S.credentials.map(
				CurrentSchema.withoutEmptyMetadata,
			),
		},
	};
}

export type CredentialKeyPair = {
	kid: string,
	did: string,
	alg: string,
	publicKey: JWK,
	privateKey: JWK,
}

export type WrappedPrivateKey = {
	privateKey: BufferSource,
	aesGcmParams: AesGcmParams,
	unwrappedKeyAlgo: EcKeyImportParams,
}

export type PrivateData = WalletStateContainer;

export async function parsePrivateData(privateData: Uint8Array): Promise<EncryptedContainer> {
	return jsonParseTaggedBinary(new TextDecoder().decode(privateData));
}

export function serializePrivateData(privateData: EncryptedContainer): Uint8Array {
	return new TextEncoder().encode(jsonStringifyTaggedBinary(privateData));
}

export async function updatePrivateData(
	privateData: EncryptedContainer,
	update: (
		privateData: PrivateData,
	) => Promise<PrivateData>,
	onEncrypt: OnEncrypt,
	onDecrypt: OnDecrypt,
): Promise<EncryptedContainer> {
	const privateDataContent = await update(
		await decryptPrivateData(privateData.ciphertext, onDecrypt),
	);

	return {
		...privateData,
		ciphertext: await encryptPrivateData(privateDataContent, onEncrypt),
		jwe: PLACEHOLDER_JWE,
	};
}

export async function openPrivateData(
	privateData: EncryptedContainer,
	onDecrypt: OnDecrypt,
): Promise<[PrivateData, WalletState]> {
	const openedPrivateData = await decryptPrivateData(privateData.ciphertext, onDecrypt);
	return [openedPrivateData, foldState(openedPrivateData)];
}

export async function toSessionCopy<C extends EncryptedContainer>(
	container: C,
	content: PrivateData,
	onEncryptForSession: OnEncryptForSession,
): Promise<C> {
	return {
		...container,
		ciphertext: await encryptPrivateData(content, onEncryptForSession),
	};
}

async function encryptPrivateData(
	privateData: PrivateData,
	onEncrypt: OnEncrypt,
): Promise<Uint8Array> {
	const cleartext = new TextEncoder().encode(
		jsonStringifyTaggedBinary(privateData),
	);

	const ciphertext = await onEncrypt(cleartext);

	return ciphertext;
}

async function decryptPrivateData(
	ciphertext: Uint8Array,
	onDecrypt: OnDecrypt,
): Promise<PrivateData> {
	const container = jsonParseTaggedBinary(
		new TextDecoder().decode(await onDecrypt(ciphertext)),
	);
	CurrentSchema.assertSupportedContainer(container);
	return migrateV4PrivateData(container);
}

function makeRegistrationPrfExtensionInputs(credential: PublicKeyCredential, prfSalt: BufferSource): {
	allowCredentials: PublicKeyCredentialDescriptor[],
	prfInput: PrfExtensionInput,
} {
	return {
		allowCredentials: [{
			type: "public-key",
			id: credential.rawId,
			transports: (credential.response as AuthenticatorAttestationResponse).getTransports() as AuthenticatorTransport[],
		}],
		prfInput: { eval: { first: prfSalt } },
	};
}

export function makeAssertionPrfExtensionInputs(passkeys: UnverifiedPasskey[]): {
	allowCredentials: PublicKeyCredentialDescriptor[],
	prfInput: PrfExtensionInput,
} {
	return {
		allowCredentials: passkeys.map((passkey) => ({
			type: "public-key",
			id: passkey.credentialId,
		})),
		prfInput: {
			evalByCredential: passkeys.reduce(
				(result: { [credentialId: string]: { first: BufferSource } }, passkey) => {
					result[toBase64Url(passkey.credentialId)] = { first: passkey.prfInput };
					return result;
				},
				{},
			),
		}
	};
}

function filterPrfAllowCredentials(credential: PublicKeyCredential | null, prfInputs: PrfInputs): PrfInputs {
	if (credential) {
		return {
			allowCredentials: prfInputs?.allowCredentials?.filter(credDesc => byteArrayEquals(credDesc.id, credential.rawId)),
			prfInput: (
				"evalByCredential" in prfInputs.prfInput
					? {
						evalByCredential: filterObject(
							prfInputs.prfInput.evalByCredential,
							(_, credIdB64u) => credIdB64u === credential.id,
						),
					}
					: prfInputs.prfInput
			),
		};
	} else {
		return prfInputs;
	}
}

async function getPrfOutput(
	credential: PublicKeyCredential | null,
	prfInputs: PrfInputs,
	promptForRetry: () => Promise<boolean | AbortSignal>,
): Promise<[ArrayBuffer, PublicKeyCredential]> {
	const clientExtensionOutputs = credential?.getClientExtensionResults() as { prf?: PrfExtensionOutput } | null;
	const canRetry = !clientExtensionOutputs?.prf || clientExtensionOutputs?.prf?.enabled;

	if (credential && clientExtensionOutputs?.prf?.results?.first) {
		return [clientExtensionOutputs?.prf?.results?.first, credential];

	} else if (canRetry) {
		const retryOrAbortSignal = await promptForRetry();
		if (retryOrAbortSignal) {
			try {
				// Restrict the PRF-retry to use the same passkey as the previous
				// authentication. Otherwise users may have to click through "use a
				// different option" dialogs twice in order to use a security key
				// instead of the platform authenticator, for example.
				const filteredPrfInputs = filterPrfAllowCredentials(credential, prfInputs);

				const retryCred = await navigator.credentials.get({
					publicKey: withHintsFromAllowCredentials({
						rpId: config.WEBAUTHN_RPID,
						challenge: crypto.getRandomValues(new Uint8Array(32)),
						allowCredentials: filteredPrfInputs?.allowCredentials,
						extensions: { prf: filteredPrfInputs.prfInput } as AuthenticationExtensionsClientInputs,
					}),
					signal: retryOrAbortSignal === true ? undefined : retryOrAbortSignal,
				}) as PublicKeyCredential;
				return await getPrfOutput(retryCred, prfInputs, async () => false);
			} catch (err) {
				if (err instanceof DOMException && err.name === "NotAllowedError") {
					throw new Error("Failed to evaluate PRF", { cause: { errorId: "prf_retry_failed", credential, err } });
				} else {
					throw new Error("Failed to evaluate PRF", { cause: err });
				}
			}

		} else {
			throw new Error("Canceled by user", { cause: { errorId: "canceled" } });
		}

	} else {
		throw new Error("Browser or authenticator does not support PRF", { cause: { errorId: "prf_not_supported" } });
	}
}

async function createPrfKeyEntry(
	credential: PublicKeyCredential,
	prfSalt: Uint8Array,
	promptForPrfRetry: () => Promise<boolean | AbortSignal>,
	onPrfOutput?: OnPrfOutput,
): Promise<WebauthnPrfSaltInfo> {
	const [prfOutput,] = await getPrfOutput(
		credential,
		makeRegistrationPrfExtensionInputs(credential, prfSalt),
		promptForPrfRetry,
	);
	await onPrfOutput?.(
		new Uint8Array(credential.rawId),
		prfSalt,
		new Uint8Array(prfOutput),
	);
	return {
		credentialId: new Uint8Array(credential.rawId),
		transports: (credential.response as AuthenticatorAttestationResponse).getTransports() as AuthenticatorTransport[],
		prfSalt,
	};
}

/**
 * Prompts for one of the account's passkeys and hands its PRF output to
 * `onPrfOutput`, so the output never has to leave the keystore.
 */
export async function getPrfKey(
	passkeys: UnverifiedPasskey[],
	credential: PublicKeyCredential | null,
	promptForPrfRetry: () => Promise<boolean | AbortSignal>,
	onPrfOutput?: OnPrfOutput,
): Promise<[UnverifiedPasskey, PublicKeyCredential]> {
	const [prfOutput, prfCredential] = await getPrfOutput(
		credential,
		makeAssertionPrfExtensionInputs(passkeys),
		promptForPrfRetry,
	);

	const passkey = passkeys.find((p) => toBase64Url(p.credentialId) === prfCredential.id);
	if (passkey === undefined) {
		throw new Error("PRF key not found");
	}
	await onPrfOutput?.(
		new Uint8Array(prfCredential.rawId),
		passkey.prfInput,
		new Uint8Array(prfOutput),
	);
	return [passkey, prfCredential];
}

export async function addPrf(
	privateData: EncryptedContainer,
	credential: PublicKeyCredential,
	promptForPrfRetry: () => Promise<boolean | AbortSignal>,
): Promise<EncryptedContainer> {
	const prfSalt = crypto.getRandomValues(new Uint8Array(32))
	const entry = await createPrfKeyEntry(credential, prfSalt, promptForPrfRetry);
	return {
		...privateData,
		prfKeys: [
			...privateData.prfKeys,
			entry,
		],
	};
}

export function deletePrf(privateData: EncryptedContainer, credentialId: Uint8Array): EncryptedContainer {
	return {
		...privateData,
		prfKeys: privateData.prfKeys.filter((keyInfo) => (
			toBase64Url(keyInfo.credentialId) !== toBase64Url(credentialId)
		)),
	};
}

export type UnlockSuccess = {
	privateData: EncryptedContainer,
}
export async function unlock(
	privateData: EncryptedContainer,
	onDecrypt: OnDecrypt,
): Promise<UnlockSuccess> {
	await decryptPrivateData(privateData.ciphertext, onDecrypt); // Throw error if decryption fails
	return { privateData };
}

export async function unlockPrf(
	privateData: EncryptedContainer,
	passkeys: UnverifiedPasskey[],
	credential: PublicKeyCredential,
	promptForPrfRetry: () => Promise<boolean | AbortSignal>,
	onPrfOutput: OnPrfOutput,
	onDecrypt: OnDecrypt,
): Promise<[UnlockSuccess, EncryptedContainer | null]> {
	await getPrfKey(passkeys, credential, promptForPrfRetry, onPrfOutput);
	return [await unlock(privateData, onDecrypt), null];
}

export async function init(
	prfKeys: WebauthnPrfSaltInfo[],
	onEncrypt: OnEncrypt,
	onDecrypt: OnDecrypt,
): Promise<UnlockSuccess> {
	const privateData: EncryptedContainer = {
		prfKeys,
		jwe: PLACEHOLDER_JWE,
		ciphertext: await encryptPrivateData(
			SchemaV4.WalletStateOperations.initialWalletStateContainer(),
			onEncrypt,
		),
	};

	return await unlock(privateData, onDecrypt);
}

export async function initPrf(
	credential: PublicKeyCredential,
	prfSalt: Uint8Array,
	promptForPrfRetry: () => Promise<boolean | AbortSignal>,
	onPrfOutput?: OnPrfOutput,
): Promise<WebauthnPrfSaltInfo[]> {
	return [await createPrfKeyEntry(credential, prfSalt, promptForPrfRetry, onPrfOutput)];
}

async function compressPublicKey(uncompressedRawPublicKey: Uint8Array): Promise<Uint8Array> {
	// Check if the uncompressed public key has the correct length
	if (uncompressedRawPublicKey.length !== 65 || uncompressedRawPublicKey[0] !== 0x04) {
		throw new Error('Invalid uncompressed public key format');
	}

	// Get the x-coordinate
	const x = uncompressedRawPublicKey.subarray(1, 33) as any;
	const y = uncompressedRawPublicKey.subarray(33, 65) as any;
	// Determine the parity (odd or even) from the last byte
	const parity = y % 2 === 0 ? 0x02 : 0x03;

	// Create the compressed public key by concatenating the x-coordinate and the parity byte
	const compressedPublicKey = new Uint8Array([parity, ...x]);

	return compressedPublicKey;
}

async function createW3CDID(publicKey: CryptoKey): Promise<{ didKeyString: string }> {
	const rawPublicKey = new Uint8Array(await crypto.subtle.exportKey("raw", publicKey));
	const compressedPublicKeyBytes = await compressPublicKey(rawPublicKey)
	// Concatenate keyType and publicKey Uint8Arrays
	const multicodecPublicKey = new Uint8Array(2 + compressedPublicKeyBytes.length);
	varint.encodeTo(0x1200, multicodecPublicKey, 0);

	multicodecPublicKey.set(compressedPublicKeyBytes, 2);

	// Base58-btc encode the multicodec public key
	const base58EncodedPublicKey = base58btc.encode(multicodecPublicKey);

	// Construct the did:key string
	const didKeyString = `did:key:${base58EncodedPublicKey}`;

	const doc = await didResolver.resolve(didKeyString);
	if (doc.didDocument == null) {
		throw new Error("Failed to resolve the generated DID");
	}
	return { didKeyString };
}

export async function updateWalletState(
	privateData: EncryptedContainer,
	walletStateContainer: WalletStateContainer,
	onEncrypt: OnEncrypt,
	onDecrypt: OnDecrypt,
): Promise<{ newContainer: EncryptedContainer }> {

	return {
		newContainer: await updatePrivateData(
			privateData,
			async (privateData: PrivateData) => {
				return {
					...privateData,
					...walletStateContainer,
				}
			},
			onEncrypt,
			onDecrypt,
		)
	}
}

async function createDid(publicKey: CryptoKey, didKeyVersion: DidKeyVersion): Promise<string> {
	if (didKeyVersion === "p256-pub") {
		const { didKeyString } = await createW3CDID(publicKey);
		return didKeyString;
	} else if (didKeyVersion === "jwk_jcs-pub") {
		const publicKeyJwk = await crypto.subtle.exportKey("jwk", publicKey);
		return didUtil.createDid(publicKeyJwk as JWK);
	}
}

export async function createDidFromJwk(publicKeyJwk: JWK, didKeyVersion: DidKeyVersion): Promise<string> {
	const { kty, crv, x, y } = publicKeyJwk;
	const publicKey = await crypto.subtle.importKey(
		'jwk',
		{ kty, crv, x, y },
		{ name: 'ECDSA', namedCurve: 'P-256' },
		true,
		['verify'],
	);
	return createDid(publicKey, didKeyVersion);
}
