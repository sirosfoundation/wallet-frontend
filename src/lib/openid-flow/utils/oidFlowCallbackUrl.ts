import type { OIDFlowCallbackURL } from '../types/OIDFlowTypes';

/**
 * Parses a callback URL to determine the OpenID flow type and relevant parameters.
 */
export function parseOIDFlowCallbackUrl(url: URL, routerState?: any): OIDFlowCallbackURL {
	// credential offer
	if (
		url.protocol === 'openid-credential-offer:' ||
		url.searchParams.get('credential_offer') ||
		url.searchParams.get('credential_offer_uri')
	) return {
		protocol: 'oid4vci',
		type: 'credential_offer',
		url,
	};

	// reissuance
	if (
		typeof routerState === 'object' &&
		routerState !== null &&
		typeof routerState.reissueBatchId === 'number'
	) return {
		protocol: 'oid4vci',
		type: 'reissue',
		url,
		batchId: routerState.reissueBatchId,
	};

	// authorization code
	if (url.searchParams.get('code')) return {
		protocol: 'oid4vci',
		type: 'authorization_code',
		url,
	};

	// DC API authorization request
	if (
		url.searchParams.get('request_id') &&
		(
			url.searchParams.get('response_mode') === 'dc_api' ||
			url.searchParams.get('response_mode') === 'dc_api.jwt' ||
			url.searchParams.has('request_protocol') ||
			url.searchParams.get('request')
		)
	) return {
		protocol: 'oid4vp',
		type: 'dc_api_request',
		url,
	};

	// authorization request
	if (
		url.searchParams.get('client_id') &&
		(url.searchParams.has('request_uri') ||
			(url.searchParams.has('response_type') && url.searchParams.has('dcql_query')))
	) return {
		protocol: 'oid4vp',
		type: 'presentation_request',
		url,
	};

	// authorization error
	if (
		url.searchParams.get('state') &&
		url.searchParams.get('error')
	) return {
		protocol: 'unknown',
		type: 'authorization_error',
		url,
	};

	// No recognizable parameters
	return {
		protocol: 'none',
		type: 'none',
		url,
	};
}
