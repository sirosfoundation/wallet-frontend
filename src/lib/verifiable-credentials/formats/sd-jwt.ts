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
