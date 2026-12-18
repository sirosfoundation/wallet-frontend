import z from 'zod';

const bytes = z.custom<Uint8Array>((value) => value instanceof Uint8Array);

export type KnownPasskey = z.infer<typeof knownPasskeySchema>;
export const knownPasskeySchema = z.object({
	credentialId: bytes,
	prfInput: bytes,
});

export type KnownUser = z.infer<typeof knownUserSchema>;
export const knownUserSchema = z.object({
	userId: z.string(),
	userHandle: bytes,
	displayName: z.string(),
	tenant: z.object({
		id: z.string(),
		displayName: z.string().optional(),
	}).optional(),
	passkeys: z.array(knownPasskeySchema),
	headHash: bytes.optional(),
	lastUsedAt: z.number().optional(),
});

