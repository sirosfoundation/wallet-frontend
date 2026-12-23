import { z } from 'zod';
import type { AuthErrorCode } from './tokens/types';

export const TokenResponseSchema = z.object({
	access_token: z.string(),
	token_type: z.literal('Bearer'),
	expires_in: z.number(),
});
export type TokenResponse = z.infer<typeof TokenResponseSchema>;

export const AccessTokenPayloadSchema = z.object({
	sub: z.string().optional(),
	aud: z.string(),
	tenant_id: z.string(),
	tac: z.string(),
	acr: z.enum(['urn:siros:acr:passkey', 'urn:siros:acr:oidc']).optional(),
	exp: z.number(),
});
export type AccessTokenPayload = z.infer<typeof AccessTokenPayloadSchema>;

export class AuthError extends Error {
	constructor(
		public readonly code: AuthErrorCode,
		message: string,
		options?: ErrorOptions,
	) {
		super(message, options);
		this.name = 'AuthTokenError';
	}
}
