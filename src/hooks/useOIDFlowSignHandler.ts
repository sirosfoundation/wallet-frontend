import { useContext, useCallback, useLayoutEffect, useRef } from 'react';
import SessionContext from '@/context/SessionContext';
import { logger } from '@/logger';
import { OPENID4VCI_MAX_ACCEPTED_BATCH_SIZE, OPENID4VCI_PROOF_TYPE_PRECEDENCE, WIA_ENABLED, BACKEND_URL } from '@/config';
import type { ProofObject, SignHandlerRequest, SignResponse } from '@/lib/openid-flow/transports/OIDFlowWebSocketTransport';
import { attestFlowIfEnabled, buildClientAttestationPop } from '@/lib/services/WIA';
import { buildDPoPProof } from '@/lib/utils/dpop';
import { useHttpClient } from './useHttpClient';
import { useWscdManagerClient } from './useWscdManagerClient';

type OIDFlowSignRequest = Pick<SignHandlerRequest, 'flowId' | 'action' | 'params'>;
type OIDFlowSignOptions = OIDFlowSignRequest['params'];

export type OIDFlowSignResponse = Pick<SignResponse,
	'proofs' | 'clientAttestation' | 'clientAttestationPoP' | 'dpopKeyId' | 'dpopProof'>;

export function useOIDFlowSignHandler() {
	const {
		api,
		keystore,
		authTokens,
		oidFlowClientAuthMaterialManager,
	} = useContext(SessionContext);
	const httpClient = useHttpClient();
	const wscd = useWscdManagerClient();
	const account = keystore?.isOpen() ? keystore.getUserHandleB64u() : null;
	const activeAccount = useRef<string | null>(null);
	useLayoutEffect(() => {
		activeAccount.current = account;
		return () => { activeAccount.current = null; };
	}, [account]);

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
		if (!Number.isSafeInteger(count) || count < 1 || count > OPENID4VCI_MAX_ACCEPTED_BATCH_SIZE) {
			throw new Error('Invalid issuance request');
		}
		// Key generation can replace the keystore. Follow the unlocked account instead.
		const assertActive = () => {
			if (!account || activeAccount.current !== account) throw new Error('Issuance session ended');
		};
		assertActive();

		// Select proof type
		logger.debug(`[WS Sign Handler] Selecting proof type from precedence: ${OPENID4VCI_PROOF_TYPE_PRECEDENCE}`);
		let proofType = OPENID4VCI_PROOF_TYPE_PRECEDENCE
			.split(',')
			.find(type => proofTypesSupported[type]) as 'jwt' | 'attestation' | undefined;

		if (proofType === 'attestation') {
			try {
				const keypairs = await wscd.generateKeypairs(count);
				assertActive();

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
				assertActive();
				return { proofs };
			} catch (err) {
				assertActive();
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

			const signed = await wscd.generateOpenid4vciProofs(requests);
			assertActive();
			if (signed.length !== count) throw new Error('Unexpected issuance proof count');
			return { proofs: signed.map(jwt => ({ proof_type: 'jwt', jwt })) };
		}

		throw new Error(`Unsupported proof type requested: ${proofType}`);
	}, [wscd, api, account]);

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
				throw new Error('The wallet handles presentation locally');
			default:
				throw new Error(`Unknown sign action: ${request.action}`);
		}
	}, [keystore, generateProof, signClientAuth]);

	return { handleSignRequest };
}
