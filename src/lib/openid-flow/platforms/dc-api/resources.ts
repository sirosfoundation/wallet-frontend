import { DcqlQuery } from 'dcql';
import { z } from 'zod';
import { requestsZkpReq } from '../../utils/zkp-req-policy';

export interface DCAPIMode {
	readonly verifiedOrigin: string;
	initialize(envelope: DCAPIEnvelope): Promise<void>;
	originHandshake(
		envelope: DCAPIEnvelope,
		expectedOrigins?: string[],
	): Promise<string>;
	send(response: DCAPIResponse): void;
	close(): void;
}

export type DCApiResponseMode = z.infer<typeof DCApiResponseModeSchema>;
export const DCApiResponseModeSchema = z
	.enum(['dc_api', 'dc_api.jwt'], {
		error: "response_mode must be 'dc_api' or 'dc_api.jwt'",
	})
	.default('dc_api');

export type KeyMaterial = z.infer<typeof KeyMaterialSchema>;
export const KeyMaterialSchema = z.discriminatedUnion('type', [
	z.object({ type: z.literal('x5c'), value: z.array(z.string()) }),
	z.object({ type: z.literal('jwk'), value: z.looseObject({}) }),
	z.object({ type: z.literal('kid'), value: z.string() }),
]);

export type ClientMetadata = z.infer<typeof ClientMetadataSchema>;
export const ClientMetadataSchema = z
	.looseObject({
		jwks: z.object({ keys: z.array(z.looseObject({})) }).optional(),
		authorization_encrypted_response_alg: z.string().optional(),
		authorization_encrypted_response_enc: z.string().optional(),
	});

export const dcqlQuerySchema = z.custom<DcqlQuery.Input>(
	(val) => {
		if (!val || typeof val !== 'object') return false;
		// Rust reviews the raw proof queries. Parsing them with the ordinary
		// DCQL package would reject the extension before signature verification.
		if (requestsZkpReq(val)) {
			const entries = (val as { credentials: unknown[] }).credentials;
			return entries.every(entry => entry && typeof entry === 'object' &&
				'id' in entry && typeof entry.id === 'string' && entry.id.length > 0);
		}
		try {
			DcqlQuery.parse(val as DcqlQuery.Input);
			return true;
		} catch {
			return false;
		}
	},
	{ message: 'Invalid dcql_query' },
);

const BaseDCApiRequestSchema = z
	.object({
		nonce: z
			.string({
				error: (issue) =>
					issue.input === undefined
						? 'Missing required nonce parameter'
						: undefined,
			})
			.min(1, 'nonce cannot be empty'),
		dcqlQuery: dcqlQuerySchema,
		responseMode: DCApiResponseModeSchema,
	})
	.strict();

export type SignedDCAPIRequest = z.infer<typeof SignedDCApiRequestSchema>;
export const SignedDCApiRequestSchema = BaseDCApiRequestSchema.extend({
	clientId: z
		.string({
			error: (issue) =>
				issue.input === undefined
					? 'Missing client_id in JWT payload'
					: undefined,
		})
		.min(1, 'client_id cannot be empty'),
	keyMaterial: KeyMaterialSchema,
	rawJwt: z.string().min(1),
	expectedOrigins: z
		.array(z.string(), {
			error: (issue) =>
				issue.input === undefined
					? 'Missing expected_origins in signed request'
					: undefined,
		})
		.min(1, 'expected_origins cannot be empty'),
	clientMetadata: ClientMetadataSchema.optional(),
}).strict();

export type UnsignedDCAPIRequest = z.infer<typeof UnsignedDCApiRequestSchema>;
export const UnsignedDCApiRequestSchema = BaseDCApiRequestSchema;

export type DCAPIRequestProtocol = z.infer<typeof DCAPIRequestProtocolSchema>;
export const DCAPIRequestProtocolSchema = z.enum([
	'openid4vp-v1',
	'openid4vp-v1-unsigned',
	'openid4vp-v1-signed',
]);

export type DCAPIEnvelope = z.infer<typeof DCAPIEnvelopeSchema>;
export const DCAPIEnvelopeSchema = z.object({
	requestId: z
		.string({ error: 'Missing request_id' })
		.min(1, 'Missing request_id'),
	requestProtocol: DCAPIRequestProtocolSchema.optional(),
	requestOrigin: z.string().optional(),
	selectedCredentialIDs: z.array(z.string()).default([]),
});

export type DCAPIResponse = {
	requestId: string;
	payload: Record<string, unknown>;
};
