import { useContext, useCallback } from 'react';
import SessionContext from '@/context/SessionContext';
import { logger } from '@/logger';
import { OPENID4VCI_PROOF_TYPE_PRECEDENCE, WIA_ENABLED, BACKEND_URL } from '@/config';
import { base64url } from 'jose';
import {
	applySelectiveDisclosure,
	type ClaimPath,
} from '@/lib/verifiable-credentials';
import { detectCredentialFormat, VerifiableCredentialFormat } from 'wallet-common';
import { attestFlowIfEnabled, buildClientAttestationPop } from '@/lib/services/WIA';
import { buildDPoPProof } from '@/lib/utils/dpop';
import { useHttpClient } from './useHttpClient';
import { useWscdManagerClient } from './useWscdManagerClient';
import { IWscdManagerClient } from '@/lib/wscd-manager';
import { transactionDataResponseParams, UnsupportedTransactionDataError } from '@/lib/openid-flow/utils/transactionData';
interface ProofTypeConfig {
	key_attestations_required?: Record<string, unknown> | null;
	proof_signing_alg_values_supported: string[];
}

interface ProofTypesSupported {
	jwt?: ProofTypeConfig;
	attestation?: ProofTypeConfig;
	cwt?: ProofTypeConfig;
}

export type OIDFlowSignOptions = {
	audience?: string;
	nonce?: string;
	issuer?: string;
	proofType?: string;
	proofTypesSupported?: ProofTypesSupported;
	count?: number;
	origin?: string;
	responseUri?: string;
	credentialsToInclude?: Array<{
		credentialId: string;
		credentialQueryId?: string;
		disclosedClaims?: ClaimPath[];
		credentialRaw?: string;
		/** The raw transaction data entries this credential's presentation binds (OID4VP §8.4). */
		transactionData?: string[];
	}>;
	verifierJwkThumbprint?: string;
	htm?: string;
	htu?: string;
	dpopNonce?: string;
	ath?: string;
	keyId?: string;
	attestationChallenge?: string;
}

export interface OIDFlowSignRequest {
	flowId: string;
	action: 'generate_proof' | 'sign_presentation' | 'sign_client_auth';
	params: OIDFlowSignOptions;
}

/**
 * Individual proof object for OID4VCI
 */
interface ProofObjectJwt {
	proof_type: 'jwt';
	jwt: string;
}
interface ProofObjectCwt {
	proof_type: 'cwt';
	cwt: string;
}
interface ProofObjectAttestation {
	proof_type: 'attestation';
	attestation: string;
}
export type ProofObject = ProofObjectJwt | ProofObjectCwt | ProofObjectAttestation;

/**
 * Sign response to send back to server
 */
export interface OIDFlowSignResponse {
	proofJwt?: string;       // single proof (legacy)
	proofs?: ProofObject[];  // batch proofs
	vpToken?: string;
	clientAttestation?: string;
	clientAttestationPoP?: string;
	dpopKeyId?: string;
	dpopProof?: string;
}

export function useOIDFlowSignHandler() {
	const {
		api,
		keystore,
		authTokens,
		oidFlowClientAuthMaterialManager,
	} = useContext(SessionContext);
	const httpClient = useHttpClient();
	const wscd = useWscdManagerClient();

	const signPresentation = useCallback(async (options: OIDFlowSignOptions): Promise<OIDFlowSignResponse> => {
		const { audience, nonce, credentialsToInclude, responseUri, origin, verifierJwkThumbprint } = options;
		if (!wscd) {
			throw new Error('WscdManagerClient is not initialized');
		}
		if (!audience || !nonce) {
			throw new Error('Missing audience or nonce for presentation signing');
		}
		if (!credentialsToInclude?.length) {
			throw new Error('No credentials to include in presentation');
		}

		const vpTokenMap: Record<string, string[]> = {};
		for (const c of credentialsToInclude) {
			if (!c.credentialRaw) {
				throw new Error(`Credential not in cache: ${c.credentialId}`);
			}

			if (!c.credentialQueryId) {
				throw new Error(`Missing credentialQueryId for credential: ${c.credentialId}`);
			}

			const vpToken = await createVpToken(
				wscd,
				{
					credentialRaw: c.credentialRaw,
					disclosedClaims: c.disclosedClaims,
					transactionDataResponseParams: c.transactionData?.length
						? await transactionDataResponseParams(c.transactionData)
						: undefined,
				},
				{
					nonce,
					audience,
					responseUri,
					origin,
					verifierJwkThumbprint,
				}
			);

			vpTokenMap[c.credentialQueryId] = [vpToken];
		}

		logger.debug(`[WS Sign Handler] Signed VP token(s) for ${Object.keys(vpTokenMap).length} query/queries`);

		return {
			vpToken: JSON.stringify(vpTokenMap)
		};
	}, [wscd]);

	const generateProof = useCallback(async (options: OIDFlowSignOptions): Promise<OIDFlowSignResponse> => {
		const { audience, nonce, proofTypesSupported, issuer, count = 1 } = options;
		if (!wscd) {
			throw new Error('WscdManagerClient is not initialized');
		}
		if (!audience) {
			throw new Error('Missing audience for proof generation');
		}
		if (!proofTypesSupported) {
			throw new Error('Missing proofTypesSupported for proof generation');
		}
		logger.debug(`[WS Sign Handler] Received supported proof types: ${JSON.stringify(proofTypesSupported)}`);

		// Select proof type
		logger.debug(`[WS Sign Handler] Selecting proof type from precedence: ${OPENID4VCI_PROOF_TYPE_PRECEDENCE}`);
		let proofType = OPENID4VCI_PROOF_TYPE_PRECEDENCE
			.split(',')
			.find(type => proofTypesSupported[type]) as 'jwt' | 'attestation' | undefined;

		if (proofType === 'attestation') {
			try {
				const keypairs = await wscd.generateKeypairs(count);

				const response = await api.post('/wallet-provider/key-attestation/generate', {
					jwks: keypairs.map(kp => kp.publicKey),
					openid4vci: { nonce },
				});

				const keyAttestation = response.data?.key_attestation;
				if (!keyAttestation || typeof keyAttestation !== 'string') {
					throw new Error('Failed to get key attestation from wallet backend');
				}

				const proofs: ProofObject[] = [{ proof_type: 'attestation', attestation: keyAttestation }];

				logger.debug(`[WS Sign Handler] Generated attestation proof for ${count} key(s)`);
				return { proofs };
			} catch (err) {
				// An attestation proof is Tier 3 (best-effort) per config.ts's
				// WIA_ENABLED docs: it should never block issuance. Fall back to a
				// jwt proof when the issuer accepts one, instead of failing the
				// whole sign request.
				if (!proofTypesSupported['jwt']) {
					throw err;
				}
				logger.warn('[WS Sign Handler] attestation proof failed; falling back to a jwt proof', err);
				proofType = 'jwt';
			}
		}

		if (proofType === 'jwt') {
			// Generate multiple proofs based on count
			const requests = Array.from({ length: count }, () => ({
				nonce,
				audience,
				issuer,
			}));

			const proof_jwts = await wscd.generateOpenid4vciProofs(requests);

			const proofs: ProofObject[] = proof_jwts.map(jwt => ({
				proof_type: proofType,
				jwt,
			}));

			logger.debug(`[WS Sign Handler] Generated ${proofs.length} proof(s)`);
			return { proofs };
		}

		throw new Error(`Unsupported proof type requested: ${proofType}`);
	}, [wscd, api]);

	const signClientAuth = useCallback(async (
		options: OIDFlowSignOptions,
		flowId: string,
	): Promise<OIDFlowSignResponse> => {
		const { audience, issuer, htm, htu, dpopNonce, ath, attestationChallenge } = options;

		if (!wscd) {
			throw new Error('WscdManagerClient is not initialized');
		}

		const authMaterial = await oidFlowClientAuthMaterialManager.getAuthMaterial(
			flowId
		);

		const response: OIDFlowSignResponse = { dpopKeyId: authMaterial.dpopKeyId };

		if (htm && htu) {
			response.dpopProof = await buildDPoPProof(
				authMaterial.keyPair,
				{
					htm,
					htu,
					ath,
					nonce: dpopNonce
				},
			);
		}

		if (audience && issuer) {
			try {
				const wia = await attestFlowIfEnabled(
					httpClient,
					(await authTokens.ensureBackendToken()).raw,
					WIA_ENABLED,
					authMaterial.wia,
					authMaterial.keyPair,
					issuer,
					BACKEND_URL,
				);

				if (wia) {
					oidFlowClientAuthMaterialManager.attachWia(flowId, wia);
					response.clientAttestation = wia;
					response.clientAttestationPoP = await buildClientAttestationPop(
						authMaterial.keyPair,
						issuer,
						audience,
						attestationChallenge,
					);
				}
			}
			catch (err) {
				logger.debug(
					'[WS Sign Handler] WIA attach failed; proceeding DPoP-only',
					err,
				);
			}
		}

		return response;
	}, [oidFlowClientAuthMaterialManager, httpClient, authTokens, wscd]);

	const handleSignRequest = useCallback(async (request: OIDFlowSignRequest): Promise<OIDFlowSignResponse> => {
		logger.debug('[WS Sign Handler] Received sign request:', request.action);

		if (!keystore) throw new Error('Keystore not available');

		switch (request.action) {
			case 'sign_client_auth':
				return await signClientAuth(request.params, request.flowId);
			case 'generate_proof':
				return await generateProof(request.params);
			case 'sign_presentation':
				return await signPresentation(request.params);
			default:
				throw new Error(`Unknown sign action: ${request.action}`);
		}
	}, [keystore, generateProof, signPresentation, signClientAuth]);

	return { handleSignRequest, signPresentation, generateProof };
}
type TransactionDataResponseParams = Awaited<ReturnType<typeof transactionDataResponseParams>>;

async function createVpToken(
	wscd: IWscdManagerClient,
	credentialData: {
		credentialRaw: string;
		disclosedClaims?: ClaimPath[];
		transactionDataResponseParams?: TransactionDataResponseParams;
	},
	params: {
		nonce: string;
		audience: string;
		responseUri?: string;
		origin?: string;
		verifierJwkThumbprint?: string;
	}
) {
	const { credentialRaw, disclosedClaims, transactionDataResponseParams } = credentialData;
	const { nonce, audience, responseUri, origin, verifierJwkThumbprint } = params;

	switch (detectCredentialFormat(credentialRaw)) {
			case VerifiableCredentialFormat.DC_SDJWT:
			case VerifiableCredentialFormat.VC_SDJWT:
			case VerifiableCredentialFormat.JWT_VC_JSON:
				return await createVpTokenFromSdJwt(
					wscd,
					{
						credentialRaw,
						disclosedClaims: disclosedClaims ?? [],
					},
					{
						nonce,
						audience,
						transactionDataResponseParams,
					}
				);
			case VerifiableCredentialFormat.MSO_MDOC:
				if (transactionDataResponseParams) {
					// The mdoc device response has no place for the hashes here.
					throw new UnsupportedTransactionDataError('transaction data cannot be bound to an mdoc presentation');
				}
				return await createVpTokenFromMdoc(
					wscd,
					{
						credentialRaw,
						disclosedClaims: disclosedClaims ?? [],
					},
					{
						nonce,
						audience,
						responseUri,
						origin,
						verifierJwkThumbprint,
					}
				);
			// `vc+sd-jwt` is VC-JOSE-COSE's media type for a VCDM 2.0 credential
			// secured as an SD-JWT — not for an IETF SD-JWT VC, which is
			// `dc+sd-jwt`. A verifier asking for `vc+sd-jwt` is therefore
			// asking for a VCDM 2.0 credential and expects it inside a VCDM 2.0
			// VerifiablePresentation, not a bare SD-JWT with a key-binding JWT.
			// Nothing is lost by not using KB-JWT here: DIIP v5 discloses every
			// claim, so there are no disclosures to withhold, and holder
			// binding comes from the holder-signed presentation envelope.
			case VerifiableCredentialFormat.VCDM2_SDJWT:
			case VerifiableCredentialFormat.VCDM2_JOSE:
			case VerifiableCredentialFormat.LDP_VC:
				return await createVpTokenFromVcdm2(
					wscd,
					{ credentialRaw },
					{ nonce, audience, transactionDataResponseParams },
				);
			default:
				throw new Error('Unsupported credential format for presentation signing');
		}
}

async function createVpTokenFromSdJwt(
	wscd: IWscdManagerClient,
	credentialData: {
		credentialRaw: string;
		disclosedClaims: ClaimPath[];
	},
	params: {
		nonce: string;
		audience: string;
		transactionDataResponseParams?: TransactionDataResponseParams;
	}
): Promise<string> {
	const { credentialRaw, disclosedClaims } = credentialData;
	const { nonce, audience, transactionDataResponseParams } = params;

	const credential = await applySelectiveDisclosure(credentialRaw, disclosedClaims);
	const vpjwt = await wscd.signSdJwtPresentation({
		audience,
		nonce,
		verifiableCredential: credential,
		transactionDataResponseParams,
	});
	return vpjwt;
}

/**
 * Present a W3C VCDM 2.0 credential.
 *
 * There is no selective disclosure here: neither an enveloped credential nor a
 * plain Data Integrity proof supports it, so the whole credential is
 * presented. (`ecdsa-sd-2023` is the format's selective-disclosure mechanism,
 * and is not supported.) Any `disclosedClaims` the caller passes are therefore
 * deliberately ignored rather than silently appearing to filter anything.
 */
async function createVpTokenFromVcdm2(
	wscd: IWscdManagerClient,
	credentialData: {
		credentialRaw: string;
	},
	params: {
		nonce: string;
		audience: string;
		transactionDataResponseParams?: TransactionDataResponseParams;
	}
): Promise<string> {
	const { credentialRaw } = credentialData;
	const { nonce, audience, transactionDataResponseParams } = params;

	// A Data Integrity credential is stored as JSON text but must be
	// presented as an object, so that it embeds in the presentation rather
	// than being double-encoded as a string.
	const credential = detectCredentialFormat(credentialRaw) === VerifiableCredentialFormat.LDP_VC
		? JSON.parse(credentialRaw)
		: credentialRaw;

	const vpjwt = await wscd.signVcdm2Presentation({
		nonce,
		audience,
		verifiableCredentials: [credential],
		transactionDataResponseParams,
	});

	return vpjwt;
}


async function createVpTokenFromMdoc(
	wscd: IWscdManagerClient,
	credentialData: {
		credentialRaw: string;
		disclosedClaims: ClaimPath[];
	},
	params: {
		nonce: string;
		audience: string;
		responseUri?: string;
		origin?: string;
		verifierJwkThumbprint?: string;
	}
): Promise<string> {
	const { credentialRaw, disclosedClaims } = credentialData;
	const { nonce, audience, responseUri, origin, verifierJwkThumbprint } = params;

	if (!responseUri && !origin) {
		throw new Error('Missing responseUri or origin for mdoc presentation');
	}

	if (responseUri && origin) {
		throw new Error('Both responseUri and origin provided for mdoc presentation, only one should be provided');
	}

	if (!disclosedClaims?.length) {
		throw new Error('disclosedClaims required for mdoc presentation');
	}

	let deviceResponseMDoc: Uint8Array;
	if (responseUri) {
		deviceResponseMDoc = await wscd.generateDeviceResponse({
			credential: credentialRaw,
			disclosedClaims,
			sessionTranscript: {
				clientId: audience,
				responseUri,
				nonce,
				jwkThumbprint: verifierJwkThumbprint ?? undefined,
			},
		});

	} else if (origin) {
		deviceResponseMDoc = await wscd.generateDeviceResponseForDCAPI({
			credential: credentialRaw,
			disclosedClaims,
			sessionTranscript: {
				origin,
				nonce,
				jwkThumbprint: verifierJwkThumbprint ?? undefined,
			},
		});
	} else {
		throw new Error('Unexpected error: neither responseUri nor origin provided for mdoc presentation');
	}

	// Both WSCD calls above are typed `Promise<Uint8Array>`, so there is no
	// encodable-object case to narrow for here.
	return base64url.encode(deviceResponseMDoc);
}
