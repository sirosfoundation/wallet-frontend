import { base64url } from 'jose';
import { cborDecode, cborEncode } from '@auth0/mdl/lib/cbor';

/**
 * Extract the base64url-encoded IssuerSigned structure from a stored mdoc
 * credential, which may be either a full DeviceResponse envelope or a bare
 * IssuerSigned already.
 *
 * A bare IssuerSigned is returned untouched rather than re-encoded, so the
 * bytes the issuer signed reach the verifier exactly as issued.
 *
 * Decoding here uses mdl's CBOR codec, never cbor-x's defaults. cbor-x
 * decodes maps to plain JavaScript objects, whose keys can only be strings,
 * so a decode/encode round-trip rewrites COSE's integer header labels as
 * decimal strings - issuerAuth's x5chain label 33 becomes "33". Byte strings
 * survive that round-trip untouched, so the corruption is invisible in the
 * credential's payload and signature, and the unprotected header carrying
 * the label is not covered by the COSE signature either. The result reaches
 * a verifier as a correctly-signed credential that appears to carry no
 * certificate chain at all.
 *
 * @param raw - Base64url-encoded DeviceResponse or IssuerSigned
 * @returns Base64url-encoded IssuerSigned
 */
export function extractIssuerSignedB64(raw: string): string {
	const decoded = cborDecode(base64url.decode(raw));
	if (!(decoded instanceof Map)) {
		return raw;
	}

	// Absent `documents` means this is already a bare IssuerSigned. Present
	// but unusable means a malformed DeviceResponse, which must not be passed
	// off as an IssuerSigned - doing so only defers the failure to a parser
	// that can no longer explain it.
	const documents = decoded.get('documents');
	if (documents === undefined) {
		return raw;
	}
	if (!Array.isArray(documents) || documents.length === 0) {
		throw new Error(
			'Malformed DeviceResponse: `documents` is present but empty',
		);
	}

	const first = documents[0];
	const issuerSigned =
		first instanceof Map ? first.get('issuerSigned') : undefined;
	if (!issuerSigned) {
		throw new Error(
			'Malformed DeviceResponse: first document has no `issuerSigned`',
		);
	}

	return base64url.encode(cborEncode(issuerSigned));
}

/**
 * The user data of a parsed mdoc. Its signedClaims hold only the namespaces.
 */
export function getMdocUserClaims(
	signedClaims: Record<string, unknown>,
): Record<string, unknown> {
	return signedClaims;
}
