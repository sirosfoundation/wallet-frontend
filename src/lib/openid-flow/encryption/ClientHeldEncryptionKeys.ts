/**
 * Per-flow OID4VCI response-encryption keys, held by the wallet.
 *
 * The engine (go-wallet-backend) relays ciphertext only: the wallet generates the
 * credential-response encryption key and decrypts the issuer's response itself, so an
 * issued credential or a delivered seed never reaches the engine in clear.
 *
 * Nothing here logs key material, JWE plaintext, credentials or seeds, and errors carry
 * no contents.
 */

import { compactDecrypt, exportJWK, generateKeyPair } from 'jose';
import type { JWK, KeyLike } from 'jose';
import { ClientHeldEncryptionError, LEGACY_SECRET_MEMBER } from '../errors';
import { isSupportedAlg, isSupportedEnc } from './algorithms';
import { carriesLegacySecretMember } from './legacy-secret-members';

// This issuance path cannot store auxiliary data. Don't expose it as display
// metadata or acknowledge credentials whose openings would be discarded.
export function carriesAuxiliaryData(body: Record<string, unknown>): boolean {
	const pending: unknown[] = [body];
	while (pending.length) {
		const value = pending.pop();
		if (!value || typeof value !== 'object') continue;
		if (Object.hasOwn(value, 'auxiliary_data')) return true;
		for (const child of Object.values(value)) pending.push(child);
	}
	return false;
}

/** Credentials per response the engine accepts as a count (go-wallet-backend contract F.5). */
const MAX_CREDENTIAL_COUNT = 256;

/** `credential_response_encryption` as carried by a `generate_proof` sign request. */
export interface CredentialResponseEncryptionRequest {
	alg: string;
	enc: string;
	required?: boolean;
}

/** A generated key: its public JWK and the generation that owns it (see {@link ClientHeldEncryptionKeys.dropGeneration}). */
export interface GeneratedResponseKey {
	jwk: JWK;
	generation: number;
}

/** What the wallet keeps from ONE decrypted Credential Response (never merged across responses). */
export interface DecryptedCredentialResponse {
	/** Credential values, in response order. */
	credentials: string[];
	/** This response's own response-level `credential_metadata`, as received. */
	credentialMetadata?: Record<string, unknown>;
	/** This response's own `notification_id`, as received. */
	notificationId?: string;
}

/**
 * The only thing the engine is told about a decrypted response: EXACTLY ONE of
 * how many credentials were issued, or the deferred transaction to poll. (An
 * error is the third shape, carried by the sign response's `error`.)
 */
export type DecryptControlFields =
	| { credentialCount: number }
	| { transactionId: string; interval?: number };

interface FlowKey {
	privateKey: KeyLike | Uint8Array;
	/** The negotiated pair: the issuer's JWE must use exactly this. */
	alg: string;
	enc: string;
	/**
	 * Guards against decrypting another configuration's response.
	 */
	credentialConfigurationId: string;
}

/**
 * Per-flow response-encryption keys, in memory only.
 *
 * A fresh key pair is made for every `generate_proof` request (a c_nonce retry sends a new
 * request and so gets a new key); the previous key of the flow is dropped at once. The
 * private key is non-extractable where the runtime honours that (WebCrypto in a browser).
 *
 * Responses are kept per configuration, as a flow issues several in
 * turn and all are needed at completion. Older engines send no
 * configuration id; that counts as one configuration, `''`.
 */
export class ClientHeldEncryptionKeys {
	readonly #keys = new Map<string, FlowKey>();
	/**
	 * Per flow: the latest decrypted response of each credential configuration.
	 */
	readonly #responses = new Map<string, Map<string, DecryptedCredentialResponse>>();
	/**
	 * Kept after the key is replaced, so a plaintext answer for a
	 * configuration that was offered a key is still refused.
	 */
	readonly #offered = new Map<string, Set<string>>();
	/**
	 * The generation a flow's key is being (or was) made for. drop()/clear() and a newer
	 * generate() invalidate it, so a key whose generation was still pending when the flow
	 * ended (or was superseded) is never stored or returned, and a request's own cleanup
	 * cannot remove a newer request's key.
	 */
	readonly #generations = new Map<string, number>();
	#generationCounter = 0;

	/**
	 * Each OID4VCI 1.0 section 8.3 `credentials` entry is an object with a `credential` field: the INNER value is
	 * what the wallet stores (a string, or the JSON of an object credential such as `ldp_vc`). Anything else is refused.
	 */
	static #credentialsOf(body: Record<string, unknown>): string[] {
		if (body.credentials === undefined) {
			return [];
		}
		if (!Array.isArray(body.credentials)) {
			throw new ClientHeldEncryptionError('The decrypted credential response has no credentials list');
		}
		return body.credentials.map((entry) => {
			if (!entry || typeof entry !== 'object' || Array.isArray(entry) || !('credential' in entry)) {
				throw new ClientHeldEncryptionError('The decrypted credential response has an entry without a credential');
			}
			const inner = (entry as { credential: unknown }).credential;
			if (typeof inner === 'string' && inner !== '') {
				return inner;
			}
			if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
				return JSON.stringify(inner);
			}
			throw new ClientHeldEncryptionError('The decrypted credential response has an unusable credential');
		});
	}

	/**
	 * A new key means a new issuer answer for this configuration, so its
	 * old response must not be matched. Other configurations' responses
	 * are still needed at flow completion.
	 */
	async generate(
		flowId: string,
		request: CredentialResponseEncryptionRequest,
		credentialConfigurationId: string = '',
	): Promise<GeneratedResponseKey | undefined> {
		const required = request.required === true;

		this.#keys.delete(flowId);
		this.#responses.get(flowId)?.delete(credentialConfigurationId);

		const generation = ++this.#generationCounter;
		this.#generations.set(flowId, generation);

		if (!isSupportedAlg(request.alg) || !isSupportedEnc(request.enc)) {
			if (required) {
				throw new ClientHeldEncryptionError(
					'The issuer requires credential response encryption with an algorithm this wallet does not support',
				);
			}
			return undefined;
		}
		try {
			const { publicKey, privateKey } = await generateKeyPair('ECDH-ES', {
				crv: 'P-256',
				extractable: false,
			});
			const jwk = await exportJWK(publicKey);
			if (this.#generations.get(flowId) !== generation) {
				// The flow ended, or another request took over, while the key was made.
				throw new ClientHeldEncryptionError('The flow ended while the response encryption key was being generated');
			}

			this.#keys.set(
				flowId,
				{
					privateKey,
					alg: request.alg,
					enc: request.enc,
					credentialConfigurationId,
				});

			const offered = this.#offered.get(flowId) ?? new Set<string>();
			offered.add(credentialConfigurationId);
			this.#offered.set(flowId, offered);

			return {
				jwk: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, use: 'enc', alg: request.alg },
				generation,
			};
		} catch (err) {
			if (err instanceof ClientHeldEncryptionError) {
				throw err;
			}
			if (required) {
				throw new ClientHeldEncryptionError('Could not generate the credential response encryption key');
			}
			return undefined;
		}
	}

	has(flowId: string): boolean {
		return this.#keys.has(flowId);
	}

	/**
	 * Whether a key was ever stored for `credentialConfigurationId` in this flow.
	 * Its issuer must then answer encrypted: a plain answer for it is refused.
	 */
	offered(flowId: string, credentialConfigurationId = ''): boolean {
		return this.#offered.get(flowId)?.has(credentialConfigurationId) ?? false;
	}

	/**
	 * Whether `generation` still owns the flow's key: false once a newer request replaced it, the
	 * flow was dropped, or the key was never stored. A key must not be advertised unless it is owned.
	 */
	owns(flowId: string, generation: number): boolean {
		return this.#generations.get(flowId) === generation && this.#keys.has(flowId);
	}

	/**
	 * Decrypt one Credential Response JWE for a flow, remember what it carried (that response
	 * only) and return just what the engine needs. A response (immediate, pending or deferred)
	 * whose `credential_metadata` carries a superseded secret-bearing member is refused with
	 * LEGACY_SECRET_MEMBER before anything else is checked, and nothing is kept.
	 */
	async decrypt(flowId: string, jwe: string, credentialConfigurationId = ''): Promise<DecryptControlFields> {
		const entry = this.#keys.get(flowId);
		if (!entry) {
			throw new ClientHeldEncryptionError('No response encryption key for this flow');
		}

		if (entry.credentialConfigurationId !== credentialConfigurationId) {
			throw new ClientHeldEncryptionError('The response encryption key belongs to another credential configuration');
		}

		let plaintext: Uint8Array;
		try {
			({ plaintext } = await compactDecrypt(jwe, entry.privateKey, {
				// Exactly the negotiated pair, nothing else the issuer might pick.
				keyManagementAlgorithms: [entry.alg],
				contentEncryptionAlgorithms: [entry.enc],
			}));
		} catch {
			throw new ClientHeldEncryptionError('Could not decrypt the credential response');
		}

		let body: Record<string, unknown>;
		try {
			const parsed = JSON.parse(new TextDecoder().decode(plaintext));
			if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
				throw new Error('not an object');
			}
			body = parsed as Record<string, unknown>;
		} catch {
			throw new ClientHeldEncryptionError('The decrypted credential response is not a JSON object');
		}

		// Refused before any other check, on every response of a flow: never ignored, never stored.
		if (carriesLegacySecretMember(body.credential_metadata)) {
			throw new ClientHeldEncryptionError(
				'LEGACY_SECRET_MEMBER: the credential response carries a superseded secret member',
				LEGACY_SECRET_MEMBER,
			);
		}

		if (carriesAuxiliaryData(body)) {
			throw new ClientHeldEncryptionError('Unsupported credential auxiliary data');
		}

		const credentials = ClientHeldEncryptionKeys.#credentialsOf(body);
		const transactionId =
			typeof body.transaction_id === 'string' && body.transaction_id !== '' ? body.transaction_id : undefined;

		// Exactly one shape: credentials issued, or a deferred transaction to poll.
		if (transactionId !== undefined && credentials.length > 0) {
			throw new ClientHeldEncryptionError('The decrypted response carries both credentials and a transaction_id');
		}
		if (transactionId === undefined && (credentials.length < 1 || credentials.length > MAX_CREDENTIAL_COUNT)) {
			throw new ClientHeldEncryptionError('The decrypted response carries no usable number of credentials');
		}

		const metadata =
			body.credential_metadata && typeof body.credential_metadata === 'object' && !Array.isArray(body.credential_metadata)
				? (body.credential_metadata as Record<string, unknown>)
				: undefined;
		// drop(), clear() or a new generate() ran while decrypting:
		// storing now would bring back what they removed.
		if (this.#keys.get(flowId) !== entry) {
			throw new ClientHeldEncryptionError(
				'The response encryption key was released or superseded during decryption'
			);
		}
		// This response only: nothing is carried over from an earlier one.
		const responses = this.#responses.get(flowId) ?? new Map<string, DecryptedCredentialResponse>();
		responses.set(credentialConfigurationId, {
			credentials,
			credentialMetadata: metadata,
			notificationId:
				typeof body.notification_id === 'string' && body.notification_id !== '' ? body.notification_id : undefined,
		});
		this.#responses.set(flowId, responses);

		if (transactionId !== undefined) {
			return typeof body.interval === 'number' && Number.isFinite(body.interval)
				? { transactionId, interval: body.interval }
				: { transactionId };
		}
		return { credentialCount: credentials.length };
	}

	/**
	 * The latest decrypted response of this configuration, if any.
	 */
	response(flowId: string, credentialConfigurationId = ''): DecryptedCredentialResponse | undefined {
		return this.#responses.get(flowId)?.get(credentialConfigurationId);
	}

	/**
	 * Drop everything the flow holds, including a pending generation.
	 */
	drop(flowId: string): void {
		this.#keys.delete(flowId);
		this.#generations.delete(flowId);
		this.#responses.delete(flowId);
		this.#offered.delete(flowId);
	}

	/**
	 * Only the failed request's key goes: a newer request may own the
	 * key by now, and other configurations' responses are still needed.
	 */
	dropGeneration(flowId: string, generation: number): void {
		if (this.#generations.get(flowId) === generation) {
			this.#keys.delete(flowId);
			this.#generations.delete(flowId);
		}
	}

	clear(): void {
		this.#keys.clear();
		this.#generations.clear();
		this.#responses.clear();
		this.#offered.clear();
	}
}
