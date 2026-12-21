import {
	cborToPlain,
	decodeEnvelopedVcdm2,
	extractStatusListReference,
	VerifiableCredentialFormat,
} from 'wallet-common';
import * as jose from 'jose';
import { fromBase64Url } from '@/lib/utils';
import { cborDecode } from '@auth0/mdl/lib/cbor';
import { COSEKeyToJWK } from 'cose-kit';
import { TokenEntity } from '@sirosfoundation/token-status-list';
import { IssuerSigned } from '@owf/mdoc';
import { logger } from '@/logger';
import { extractIssuerSignedB64, getMdocUserClaims } from './formats/mdoc';
import { getSdJwtUserClaims } from './formats/sd-jwt';
import { getJwtVcJsonUserClaims, getVcdm2UserClaims } from './formats/vcdm2';

/**
 * The user data in a credential's signedClaims, or undefined for an unsupported format.
 */
export function getUserClaims(
	format: VerifiableCredentialFormat,
	signedClaims: Record<string, unknown>,
): Record<string, unknown> | undefined {
	switch (format) {
		case VerifiableCredentialFormat.VC_SDJWT:
		case VerifiableCredentialFormat.DC_SDJWT:
			return getSdJwtUserClaims(signedClaims);
		case VerifiableCredentialFormat.MSO_MDOC:
			return getMdocUserClaims(signedClaims);
		case VerifiableCredentialFormat.VCDM2_JOSE:
		case VerifiableCredentialFormat.VCDM2_SDJWT:
		case VerifiableCredentialFormat.LDP_VC:
			return getVcdm2UserClaims(signedClaims);
		case VerifiableCredentialFormat.JWT_VC_JSON:
			return getJwtVcJsonUserClaims(signedClaims);
		default:
			return undefined;
	}
}

export async function deriveHolderKidFromCredential(
	credential: string,
	format: VerifiableCredentialFormat,
): Promise<string | undefined> {
	switch (format) {
		case VerifiableCredentialFormat.VC_SDJWT:
		case VerifiableCredentialFormat.DC_SDJWT:
		case VerifiableCredentialFormat.JWT_VC_JSON: {
			const payload = credential.split('.')[1];
			if (!payload) {
				return undefined;
			}
			try {
				const decoded = JSON.parse(
					new TextDecoder().decode(fromBase64Url(payload)),
				);
				const cnf = decoded.cnf as { jwk?: jose.JWK } | undefined;
				if (cnf?.jwk) {
					return jose.calculateJwkThumbprint(cnf.jwk, 'sha256');
				}
			} catch {
				return undefined;
			}
			return undefined;
		}
		case VerifiableCredentialFormat.MSO_MDOC: {
			const credentialBytes = fromBase64Url(credential);
			const mdoc = cborDecode(credentialBytes);
			const fullMdocDocument = mdoc.get('documents');
			const msoBinaryRaw = (() => {
				if (fullMdocDocument) {
					const issuerSigned = fullMdocDocument[0].get('issuerSigned');
					const issuerAuth = issuerSigned.get('issuerAuth');
					return issuerAuth[2];
				}

				const issuerAuth = mdoc.get('issuerAuth');
				return issuerAuth[2];
			})();
			let msoBinary;
			if (msoBinaryRaw instanceof Uint8Array) {
				msoBinary = msoBinaryRaw;
			} else if (msoBinaryRaw instanceof ArrayBuffer) {
				msoBinary = new Uint8Array(msoBinaryRaw);
			} else {
				msoBinary = new Uint8Array(
					msoBinaryRaw.buffer,
					msoBinaryRaw.byteOffset || 0,
					msoBinaryRaw.byteLength || msoBinaryRaw.length,
				);
			}
			if (msoBinary && msoBinary.length > 0) {
				try {
					const msoData = cborDecode(msoBinary);
					const deviceKeyInfo = msoData.data.get('deviceKeyInfo');
					const deviceKey = deviceKeyInfo.get('deviceKey');
					const devicePublicKeyJwk = COSEKeyToJWK(deviceKey);
					const kid = await jose.calculateJwkThumbprint(
						devicePublicKeyJwk,
						'sha256',
					);

					return kid;
				} catch (e) {
					console.log('Failed to decode MSO:', e);
				}
			}
		}
	}
}

/**
 * Get token status list entity from credential.
 */
export function getTokenStatusListEntity(data: string, format: string) {
	function toTokenEntity(
		status: unknown,
		iat: number | undefined,
	): TokenEntity | undefined {
		const ref = extractStatusListReference(status);
		return (
			ref && { ...ref, iat: iat !== undefined ? Math.floor(iat) : undefined }
		);
	}

	try {
		switch (format) {
			case VerifiableCredentialFormat.MSO_MDOC: {
				const mso = IssuerSigned.fromEncodedForOid4Vci(
					extractIssuerSignedB64(data),
				).issuerAuth.mobileSecurityObject;

				return toTokenEntity(
					cborToPlain(mso.status),
					mso.validityInfo.signed.getTime() / 1000,
				);
			}
			case VerifiableCredentialFormat.VCDM2_JOSE: {
				const payload = decodeEnvelopedVcdm2(data)?.payload;
				return toTokenEntity(payload?.status, payload?.iat);
			}
			case VerifiableCredentialFormat.LDP_VC:
				return undefined;
			default: {
				// SD-JWT variants and jwt_vc_json keep status in the issuer-signed JWT.
				const payload = jose.decodeJwt(data.split('~')[0]);
				return toTokenEntity(payload.status, payload.iat);
			}
		}
	} catch {
		return undefined;
	}
}

/**
 * Infer credential format from the credential string
 */
export function inferFormatFromCredential(
	credential: string,
): VerifiableCredentialFormat {
	try {
		const jwtPart = credential.split('~')[0];
		const headerB64 = jwtPart.split('.')[0];
		const header = JSON.parse(
			atob(headerB64.replace(/-/g, '+').replace(/_/g, '/')),
		);

		if (header.typ === 'dc+sd-jwt') return VerifiableCredentialFormat.DC_SDJWT;
		if (header.typ === 'vc+sd-jwt') return VerifiableCredentialFormat.VC_SDJWT;
		if (header.typ === 'JWT' || header.typ === 'jwt_vc_json')
			return VerifiableCredentialFormat.JWT_VC_JSON;
	} catch (error) {
		logger.debug('Failed to parse credential as JWT for format inference', {
			error,
		});
	}

	try {
		const bytes = Uint8Array.from(
			atob(credential.replace(/-/g, '+').replace(/_/g, '/')),
			(c) => c.charCodeAt(0),
		);
		if (
			(bytes[0] === 0xa2 && bytes[1] === 0x6a) ||
			(bytes[0] === 0xb9 && bytes[1] === 0x00)
		) {
			return VerifiableCredentialFormat.MSO_MDOC;
		}
	} catch (error) {
		logger.debug('Failed to parse credential as MSO for format inference', {
			error,
		});
	}

	throw new Error('Unable to infer credential format');
}
