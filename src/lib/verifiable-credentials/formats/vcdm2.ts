/**
 * The user data of a parsed VCDM 2.0 credential,
 * with the same paths as its signedClaims.
 */
export function getVcdm2UserClaims(
	signedClaims: Record<string, unknown>,
): Record<string, unknown> {
	return 'credentialSubject' in signedClaims
		? { credentialSubject: signedClaims.credentialSubject }
		: {};
}

/**
 * The user data of a parsed VCDM 1.1 JWT (jwt_vc_json),
 * with the same paths as its signedClaims.
 */
export function getJwtVcJsonUserClaims(
	signedClaims: Record<string, unknown>,
): Record<string, unknown> {
	const vc = signedClaims.vc as Record<string, unknown> | undefined;
	return vc && 'credentialSubject' in vc
		? { vc: { credentialSubject: vc.credentialSubject } }
		: {};
}
