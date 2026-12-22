import { logger } from '@/logger';
import type { HttpClient } from '@sirosfoundation/http-client';
import {
	AuthZENClient,
	TrustStatus,
	type AuthZENClientConfig,
	type KeyMaterial,
} from '@sirosfoundation/authzen-client';

/**
 * Configuration for creating a trust evaluator.
 */
export interface TrustEvaluatorConfig {
	/**
	 * HTTP client for making requests.
	 */
	httpClient: HttpClient;

	/**
	 * Base URL of the wallet backend (e.g., "https://wallet-backend.example.com").
	 */
	backendUrl: string;

	/**
	 * Function to retrieve the current auth token.
	 */
	getAuthToken: () => string | Promise<string>;

	/**
	 * Tenant ID for multi-tenant backend.
	 */
	tenantId: string;

	/**
	 * Request timeout in milliseconds (default: 30000).
	 */
	timeout?: number;
}

/**
 * Issuer trust evaluation parameters.
 * @todo consider moving to wallet-common.
 */
export interface IssuerTrustEvaluationParams {
	/**
	 * The credential issuer identifier (URL).
	 */
	issuerId: string;

	/**
	 * Key material from the issuer's signed_metadata JWT or certificate.
	 * If not available, pass undefined and trust evaluation will be based on the issuer ID only.
	 */
	keyMaterial?: {
		type: 'jwk' | 'x5c';
		key: unknown | unknown[];
	};

	/**
	 * Additional context (e.g., credential configuration).
	 */
	context?: Record<string, unknown>;
}

/**
 * Issuer trust evaluation result.
 * @todo consider moving to wallet-common.
 */
export interface IssuerTrustResult {
	/**
	 * Whether the issuer is trusted.
	 */
	trusted: boolean;

	/**
	 * Trust status from AuthZEN evaluation.
	 */
	status: TrustStatus;

	/**
	 * Issuer's display name (from OIDF entity statement or DID document).
	 */
	name?: string;

	/**
	 * Issuer's logo URL.
	 */
	logo?: string;

	/**
	 * Additional metadata from trust evaluation.
	 */
	metadata?: Record<string, unknown>;
}

/**
 * Issuer trust evaluator function type.
 * @todo consider moving to wallet-common.
 */
export type IssuerTrustEvaluator = (params: IssuerTrustEvaluationParams) => Promise<IssuerTrustResult>;

/**
 * Create an issuer trust evaluator using the AuthZEN client.
 *
 * This evaluator calls the wallet backend's /v1/evaluate endpoint
 * to verify issuer trustworthiness before credential issuance.
 *
 * @example
 * ```typescript
 * const evaluateIssuer = createIssuerTrustEvaluator({
 *   httpClient: defaultHttpClient,
 *   backendUrl: BACKEND_URL,
 *   getAuthToken: () => sessionStorage.getItem('appToken'),
 *   tenantId: 'default',
 * });
 *
 * const result = await evaluateIssuer({
 *   issuerId: 'https://issuer.example.com',
 *   keyMaterial: { type: 'x5c', key: x5cChain },
 * });
 *
 * if (!result.trusted) {
 *   throw new Error('Untrusted issuer');
 * }
 * ```
 */
export function createIssuerTrustEvaluator(config: TrustEvaluatorConfig): IssuerTrustEvaluator {
	const clientConfig: AuthZENClientConfig = {
		httpClient: config.httpClient,
		baseUrl: config.backendUrl,
		getAuthToken: config.getAuthToken,
		tenantId: config.tenantId,
		timeout: config.timeout,
	};

	const authzenClient = new AuthZENClient(clientConfig);

	return async (params: IssuerTrustEvaluationParams): Promise<IssuerTrustResult> => {
		const { issuerId, keyMaterial, context } = params;

		// If no key material, use a minimal request with just the issuer ID
		const authzenKeyMaterial: KeyMaterial = keyMaterial
			? {
					type: keyMaterial.type,
					key: keyMaterial.key,
				}
			: {
					type: 'jwk' as const,
					key: {}, // Empty JWK - trust based on issuer ID resolution only
				};

		const result = await authzenClient.evaluateIssuer({
			issuerId,
			keyMaterial: authzenKeyMaterial,
			context,
		});

		if (result.ok === false) {
			logger.error('Issuer trust evaluation failed:', result.error);
			return {
				trusted: false,
				status: TrustStatus.UNKNOWN,
				metadata: { error: String(result.error) },
			};
		}

		const trustInfo = result.value;

		return {
			trusted: trustInfo.status === TrustStatus.TRUSTED,
			status: trustInfo.status,
			name: trustInfo.name,
			logo: trustInfo.logo,
			metadata: (trustInfo.metadata ?? {}) as Record<string, unknown>,
		};
	};
}
