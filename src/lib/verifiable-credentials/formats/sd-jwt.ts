import { SdJwt } from '@sd-jwt/core';
import * as jose from 'jose';
import { fromPemToPKIJSCertificate, toPem, validateChain, getPublicKeyFromB64Cert } from '../../utils/pki';
import { logger } from '@/logger';

export async function verifySdJwtBasedOnTrustAnchors(credential: string) {
	let cred = credential.split('~')[0];

	const { x5c } = JSON.parse(new TextDecoder().decode(jose.base64url.decode(cred.split('.')[0])))
	const chain = x5c.map((c) => {
		const cert = fromPemToPKIJSCertificate(toPem(c));
		return cert;
	});

	const chainValidation = await validateChain(chain, []);
	if (!chainValidation) {
		return false;
	}

	const publicKey = await jose.importX509(getPublicKeyFromB64Cert(x5c[0]), 'ES256');
	try {
		await jose.jwtVerify(cred, publicKey);
		return true;
	} catch (err) {
		logger.error('JWT verification failed:', err);
		return false;
	}
}

/**
 * Applies SD-JWT selective disclosure so only the requested claims are revealed.
 *
 * An SD-JWT contains tilde-separated disclosure segments: `<jwt>~<d1>~<d2>~...~`
 * Each disclosure reveals one claim. This function strips out disclosures for
 * claims the verifier didn't ask for, so only the requested ones remain.
 *
 * @param rawCredential - Full SD-JWT string with all disclosures
 * @param requestedClaims - Dot-separated claim paths, e.g. ["email", "address.street"]
 * @returns SD-JWT string with only the requested disclosures
 */
export async function applySelectiveDisclosure(
	rawCredential: string,
	requestedClaims: string[],
): Promise<string> {
	const hasDisclosures = rawCredential.split('~').length - 1 > 1;
	if (!hasDisclosures) {
		return rawCredential;
	}

	const sdJwt = await SdJwt.fromEncode(rawCredential, sha256Hasher);
	const presentablePaths = await sdJwt.presentableKeys(sha256Hasher);
	const expandedPaths = new Set(requestedClaims);

	for (const path of presentablePaths) {
		const requested = requestedClaims.some(
			claim => path === claim || path.startsWith(`${claim}.`),
		);
		if (requested) {
			expandedPaths.add(path);
		}
	}

	const presentationFrame = claimPathsToFrame([...expandedPaths]);
	return sdJwt.present(presentationFrame, sha256Hasher);
}

/**
 * Prepares an SD-JWT presentation for the holder to sign.
 * This includes resolving the holder's key, computing the SD-JWT hash,
 * and constructing the signing input.
 */
export async function prepareSdJwtPresentation(
	rawCredential: string,
	nonce: string,
	audience: string,
	transactionDataResponseParams?: Record<string, unknown>,
): Promise<{ kid: string; sdJwt: string; signingInput: string }> {
	const { cnf, kid } = await resolveHolderKey(rawCredential);

	const sdJwt = rawCredential.endsWith('~')
		? rawCredential
		: `${rawCredential}~`;

	const sdHash = await resolveSdHash(sdJwt);

	const header = {
		typ: 'kb+jwt',
		alg: 'ES256',
		jwk: cnf.jwk,
	};

	const payload = {
		nonce,
		aud: audience,
		sd_hash: sdHash,
		iat: Math.floor(Date.now() / 1000),
		...transactionDataResponseParams,
	};

	const signingInput = [header, payload].map(
		(obj) => {
			const
				json = JSON.stringify(obj),
				input = new TextEncoder().encode(json),
				encoded = jose.base64url.encode(input);
			return encoded;
		}
	).join('.');

	return { kid, sdJwt, signingInput };
}

type HolderKeyResolution = { cnf: { jwk: jose.JWK }; kid: string };

/**
 * Resolves the holder's public key and key ID from the raw SD-JWT credential.
 */
async function resolveHolderKey(rawCredential: string): Promise<HolderKeyResolution> {
	const [issuerJwt] = rawCredential.split('~');
	const { cnf } = jose.decodeJwt(issuerJwt) as { cnf?: { jwk?: jose.JWK } };

	if (!cnf?.jwk) throw new Error('Holder public key could not be resolved from cnf.jwk');

	const kid = await jose.calculateJwkThumbprint(cnf.jwk, 'sha256');

	return { cnf: { jwk: cnf.jwk }, kid };
}

/**
 * Resolves the SD-JWT hash from the raw credential.
 */
async function resolveSdHash(rawCredential: string): Promise<string> {
	const
		data = new TextEncoder().encode(rawCredential),
		digest = await crypto.subtle.digest('SHA-256', data),
		hash = new Uint8Array(digest);
	return jose.base64url.encode(hash);
}

/**
 * Converts dot-separated claim paths into the nested frame object that
 * @sd-jwt/core expects for selective disclosure.
 *
 * Example:
 *   ["email", "address.street"]
 *   → { email: true, address: { street: true } }
 *
 * A value of `true` means "disclose this claim".
 * A nested object means "descend into this group".
 */
function claimPathsToFrame(claimPaths: string[]): Record<string, unknown> {
	// No prototype, so a `__proto__` segment can't reach Object.prototype.
	const frame: Record<string, unknown> = Object.create(null);

	for (const path of claimPaths) {
		const segments = path.split('.');
		let node: Record<string, unknown> = frame;

		for (let i = 0; i < segments.length; i++) {
			const key = segments[i];
			if (i === segments.length - 1) {
				// An existing group already discloses this claim.
				if (typeof node[key] !== 'object') node[key] = true;
			} else {
				if (typeof node[key] !== 'object') node[key] = Object.create(null);
				node = node[key] as Record<string, unknown>;
			}
		}
	}

	return frame;
}

/** SHA-256 hasher compatible with @sd-jwt/core */
async function sha256Hasher(data: string | ArrayBuffer, alg: string): Promise<Uint8Array> {
	const bytes = typeof data === 'string'
		? new TextEncoder().encode(data)
		: new Uint8Array(data);
	return new Uint8Array(await crypto.subtle.digest(alg, bytes));
}
