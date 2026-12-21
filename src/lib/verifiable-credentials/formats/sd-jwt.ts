import {
	SdJwt,
	createHashMapping,
	getSdAlgAndPayload,
	unpack,
} from '@sd-jwt/core';
import * as jose from 'jose';
import {
	fromPemToPKIJSCertificate,
	toPem,
	validateChain,
	getPublicKeyFromB64Cert,
} from '../../utils/pki';
import { logger } from '@/logger';
import type { ClaimPath } from '../types';

/**
 * Registered SD-JWT VC and JWT claims, which are not user data.
 */
const SD_JWT_VC_TECHNICAL_CLAIMS = new Set([
	'iss',
	'sub',
	'aud',
	'iat',
	'nbf',
	'exp',
	'jti',
	'cnf',
	'status',
	'vct',
	'vct#integrity',
	'_sd',
	'_sd_alg',
]);

/**
 * The user data of a parsed SD-JWT VC, with the same paths as its signedClaims.
 */
export function getSdJwtUserClaims(
	signedClaims: Record<string, unknown>,
): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries(signedClaims)
			.filter(([key]) => !SD_JWT_VC_TECHNICAL_CLAIMS.has(key)),
	);
}

export async function verifySdJwtBasedOnTrustAnchors(credential: string) {
	let cred = credential.split('~')[0];

	const { x5c } = JSON.parse(
		new TextDecoder().decode(jose.base64url.decode(cred.split('.')[0])),
	);
	const chain = x5c.map((c) => {
		const cert = fromPemToPKIJSCertificate(toPem(c));
		return cert;
	});

	const chainValidation = await validateChain(chain, []);
	if (!chainValidation) {
		return false;
	}

	const publicKey = await jose.importX509(
		getPublicKeyFromB64Cert(x5c[0]),
		'ES256',
	);
	try {
		await jose.jwtVerify(cred, publicKey);
		return true;
	} catch (err) {
		logger.error('JWT verification failed:', err);
		return false;
	}
}

/**
 * Strips an SD-JWT down to the disclosures needed to reveal the requested claims.
 *
 * Requesting an object or list reveals everything inside it. Parent disclosures
 * are included only when the requested claim exists, so asking for a missing
 * claim reveals nothing.
 *
 * @param rawCredential - Full SD-JWT string with all disclosures
 * @param requestedPaths - DCQL claim paths, e.g. [["email"], ["address", "street"], ["nationalities", null]]
 * @returns SD-JWT string with only the requested disclosures
 */
export async function applySelectiveDisclosure(
	rawCredential: string,
	requestedPaths: ClaimPath[],
): Promise<string> {
	const hasDisclosures = rawCredential.split('~').length - 1 > 1;
	if (!hasDisclosures) {
		return rawCredential;
	}

	const sdJwt = await SdJwt.fromEncode(rawCredential, sha256Hasher);
	const disclosures = await readDisclosures(sdJwt);
	const paths = requestedPaths.filter((path) => path.length > 0);

	const kept = new Set(
		disclosures.filter(({ path }) =>
			paths.some((requested) => atOrBelow(path, requested)),
		),
	);

	// Deepest first, so an enclosing disclosure can see whether anything below
	// it is kept - including one this loop kept on an earlier, deeper turn.
	const enclosing = disclosures
		.filter(
			(entry) =>
				!kept.has(entry) &&
				paths.some((requested) => strictlyAbove(entry.path, requested)),
		)
		.sort((a, b) => b.path.length - a.path.length);

	for (const entry of enclosing) {
		const hasKeptDescendant = disclosures.some(
			(other) => kept.has(other) && strictlyAbove(entry.path, other.path),
		);

		const holdsRequestedClaim = paths.some(
			(requested) =>
				strictlyAbove(entry.path, requested) &&
				reachableWithoutFurtherDisclosure(
					entry.value,
					requested.slice(entry.path.length),
				),
		);

		if (hasKeptDescendant || holdsRequestedClaim) {
			kept.add(entry);
		}
	}

	const presentationFrame = claimPathsToFrame(
		disclosures.filter((entry) => kept.has(entry)).map(({ path }) => path),
	);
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

	const header = { typ: 'kb+jwt', alg: 'ES256', jwk: cnf.jwk };

	const payload = {
		nonce,
		aud: audience,
		sd_hash: sdHash,
		iat: Math.floor(Date.now() / 1000),
		...transactionDataResponseParams,
	};

	const signingInput = [header, payload]
		.map((obj) => {
			const json = JSON.stringify(obj),
				input = new TextEncoder().encode(json),
				encoded = jose.base64url.encode(input);
			return encoded;
		})
		.join('.');

	return { kid, sdJwt, signingInput };
}

type HolderKeyResolution = { cnf: { jwk: jose.JWK }; kid: string };

/**
 * Resolves the holder's public key and key ID from the raw SD-JWT credential.
 */
async function resolveHolderKey(
	rawCredential: string,
): Promise<HolderKeyResolution> {
	const [issuerJwt] = rawCredential.split('~');
	const { cnf } = jose.decodeJwt(issuerJwt) as { cnf?: { jwk?: jose.JWK } };

	if (!cnf?.jwk)
		throw new Error('Holder public key could not be resolved from cnf.jwk');

	const kid = await jose.calculateJwkThumbprint(cnf.jwk, 'sha256');

	return { cnf: { jwk: cnf.jwk }, kid };
}

/**
 * Resolves the SD-JWT hash from the raw credential.
 */
async function resolveSdHash(rawCredential: string): Promise<string> {
	const data = new TextEncoder().encode(rawCredential),
		digest = await crypto.subtle.digest('SHA-256', data),
		hash = new Uint8Array(digest);
	return jose.base64url.encode(hash);
}

/**
 * Lists every disclosure in the SD-JWT with its claim path and raw value.
 *
 * The raw value still holds digests in place of nested SD claims, and list
 * items keep their issued positions.
 */
async function readDisclosures(
	sdJwt: SdJwt,
): Promise<Array<{ path: string[]; value: unknown }>> {
	const payload = sdJwt.jwt?.payload ?? {};
	const disclosures = sdJwt.disclosures ?? [];

	const { _sd_alg: alg } = getSdAlgAndPayload(payload);
	const byDigest = await createHashMapping(disclosures, {
		hasher: sha256Hasher,
		alg,
	});
	const { disclosureKeymap } = await unpack(payload, disclosures, sha256Hasher);

	return Object.entries(disclosureKeymap).map(([key, digest]) => ({
		path: key.split('.').map(decodePathSegment),
		value: byDigest[digest]?.value,
	}));
}

/**
 * Reverses @sd-jwt/core's escaping of `~` and `.` inside a path segment.
 */
function decodePathSegment(segment: string): string {
	return segment.replaceAll('~1', '.').replaceAll('~0', '~');
}

/**
 * Reports whether two paths agree on every segment they share, i.e. one is
 * the other or lies inside it.
 */
function pathsOverlap(path: string[], requested: ClaimPath): boolean {
	const shared = Math.min(path.length, requested.length);
	for (let i = 0; i < shared; i++) {
		if (!segmentMatches(requested[i], path[i])) return false;
	}
	return true;
}

/**
 * Reports whether a disclosure sits at the requested path or inside it: the
 * request names this disclosure itself, or something that encloses it.
 * `["address", "street"]` is at or below `["address"]`.
 */
const atOrBelow = (d: string[], r: ClaimPath) =>
	d.length >= r.length && pathsOverlap(d, r);

/**
 * Reports whether a disclosure encloses the requested path: the request names
 * something inside this disclosure. `["address"]` is strictly above
 * `["address", "street"]`.
 */
const strictlyAbove = (d: string[], r: ClaimPath) =>
	d.length < r.length && pathsOverlap(d, r);

/**
 * Matches one requested segment against one segment of a disclosure path.
 * `null` matches any list index.
 */
function segmentMatches(
	requested: string | number | null,
	actual: string,
): boolean {
	if (requested === null) return /^\d+$/.test(actual);
	return String(requested) === actual;
}

/**
 * Reports whether `path` leads to a value inside `value` without crossing
 * another selectively disclosable claim. A digest standing in for a list item,
 * and a name that lives in `_sd` rather than as a key, are such crossings:
 * reaching past one needs that claim's own disclosure, not this one.
 */
function reachableWithoutFurtherDisclosure(
	value: unknown,
	path: ClaimPath,
): boolean {
	if (path.length === 0) return true;

	const [segment, ...rest] = path;

	if (Array.isArray(value)) {
		// A list is addressed by index, or by `null` for every item.
		if (typeof segment === 'string') return false;

		const items = segment === null ? value : [value[segment]];
		return items.some(
			(item) =>
				item !== undefined &&
				!isArrayItemDigest(item) &&
				reachableWithoutFurtherDisclosure(item, rest),
		);
	}

	if (!isRecord(value)) return false;

	// An object is addressed by key, and `_sd` holds digests, not a claim.
	if (typeof segment !== 'string' || segment === '_sd') return false;

	if (!Object.hasOwn(value, segment)) return false;

	return reachableWithoutFurtherDisclosure(value[segment], rest);
}

/**
 * Reports whether a list item is an SD placeholder (`{ "...": digest }`).
 */
function isArrayItemDigest(item: unknown): boolean {
	return isRecord(item) && '...' in item;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Converts claim paths into the nested frame object that @sd-jwt/core
 * expects for selective disclosure.
 *
 * Example:
 *   [["email"], ["address", "street"]]
 *   → { email: true, address: { street: true } }
 *
 * A value of `true` means "disclose this claim".
 * A nested object means "descend into this group".
 */
function claimPathsToFrame(claimPaths: string[][]): Record<string, unknown> {
	// No prototype, so a `__proto__` segment can't reach Object.prototype.
	const frame: Record<string, unknown> = Object.create(null);

	for (const segments of claimPaths) {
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
async function sha256Hasher(
	data: string | ArrayBuffer,
	alg: string,
): Promise<Uint8Array> {
	const bytes =
		typeof data === 'string'
			? new TextEncoder().encode(data)
			: new Uint8Array(data);
	return new Uint8Array(await crypto.subtle.digest(alg, bytes));
}
