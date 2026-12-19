import * as config from '@/config';
import type { UnverifiedPasskey } from '@/lib/private-data';
import { byteArrayEquals, toBase64Url } from './binary';
import { filterObject } from './filterObject';
import { withHintsFromAllowCredentials } from './webauthn';

/**
 * Receives a passkey's PRF output right where it's created, so it never has
 * to be passed around any other way.
 */
export type OnPrfOutput = (
	credentialId: Uint8Array,
	prfInput: Uint8Array,
	prfOutput: Uint8Array,
) => Promise<void>;

type PrfExtensionInput =
	| { eval: { first: BufferSource } }
	| { evalByCredential: PrfEvalByCredential };
type PrfEvalByCredential = { [credentialId: string]: { first: BufferSource } };
type PrfExtensionOutput = {
	enabled: boolean,
	results?: { first?: ArrayBuffer },
};
type PrfInputs = {
	allowCredentials?: PublicKeyCredentialDescriptor[],
	prfInput: PrfExtensionInput,
};

/**
 * Prompts for one of the account's passkeys and hands its PRF output to
 * `onPrfOutput`.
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

	const passkey = passkeys.find(
		(p) => toBase64Url(p.credentialId) === prfCredential.id,
	);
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

/**
 * Gets the PRF output of a newly created passkey and hands it to
 * `onPrfOutput`.
 */
export async function initPrf(
	credential: PublicKeyCredential,
	prfSalt: Uint8Array,
	promptForPrfRetry: () => Promise<boolean | AbortSignal>,
	onPrfOutput?: OnPrfOutput,
): Promise<void> {
	const [prfOutput] = await getPrfOutput(
		credential,
		makeRegistrationPrfExtensionInputs(credential, prfSalt),
		promptForPrfRetry,
	);

	await onPrfOutput?.(
		new Uint8Array(credential.rawId),
		prfSalt,
		new Uint8Array(prfOutput),
	);
}

export function makeAssertionPrfExtensionInputs(
	passkeys: UnverifiedPasskey[],
): {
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
				(result: PrfEvalByCredential, passkey) => {
					result[toBase64Url(passkey.credentialId)] = {
						first: passkey.prfInput,
					};
					return result;
				},
				{},
			),
		},
	};
}

function makeRegistrationPrfExtensionInputs(
	credential: PublicKeyCredential,
	prfSalt: BufferSource,
): {
	allowCredentials: PublicKeyCredentialDescriptor[],
	prfInput: PrfExtensionInput,
} {
	const response = credential.response as AuthenticatorAttestationResponse;

	return {
		allowCredentials: [{
			type: "public-key",
			id: credential.rawId,
			transports: response.getTransports() as AuthenticatorTransport[],
		}],
		prfInput: { eval: { first: prfSalt } },
	};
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

function filterPrfAllowCredentials(
	credential: PublicKeyCredential | null,
	prfInputs: PrfInputs,
): PrfInputs {
	if (!credential) return prfInputs;

	return {
		allowCredentials: prfInputs?.allowCredentials?.filter(
			(credDesc) => byteArrayEquals(credDesc.id, credential.rawId),
		),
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
}
