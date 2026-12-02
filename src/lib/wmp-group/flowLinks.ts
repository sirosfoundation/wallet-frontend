import { parseOIDFlowCallbackUrl } from '@/lib/openid-flow/utils/oidFlowCallbackUrl';

/** A credential offer or a presentation request found in a group message. */
export type GroupFlowLink = {
	kind: 'presentation_request' | 'credential_offer';
	/** The query to open the wallet's flow with (…/cb?<this>), as a scanned QR would. */
	search: string;
	/** Who it comes from, for display only (the flow itself checks trust). */
	requesterHost?: string;
};

// URL-like tokens: scheme://… or scheme:?… (offer and request links), no spaces or quotes.
const LINK_TOKEN = /[a-z][a-z0-9+.-]*:(?:\/\/)?\??[^\s<>"'`]+/gi;

function hostOf(value: string | null): string | undefined {
	if (!value) return undefined;
	try {
		return new URL(value).host || undefined;
	} catch {
		return undefined;
	}
}

/** The issuer named in a credential offer passed by value, if readable. */
function offerIssuerHost(url: URL): string | undefined {
	const byValue = url.searchParams.get('credential_offer');
	if (byValue) {
		try {
			return hostOf(JSON.parse(byValue)?.credential_issuer ?? null);
		} catch {
			return undefined;
		}
	}
	return hostOf(url.searchParams.get('credential_offer_uri'));
}

/**
 * The first credential offer or presentation request in a message's text, or
 * null. Only the two flows a scanned QR may start are recognised (not an
 * authorization-code callback, a DC-API request or an error).
 */
export function findFlowLink(text: string): GroupFlowLink | null {
	for (const raw of text.match(LINK_TOKEN) ?? []) {
		// Trailing punctuation belongs to the sentence, not the link.
		const candidate = raw.replace(/[.,;:!?)\]]+$/, '');
		let url: URL;
		try {
			url = new URL(candidate);
		} catch {
			continue;
		}
		const parsed = parseOIDFlowCallbackUrl(url);
		if (parsed.type === 'presentation_request') {
			return { kind: 'presentation_request', search: url.search, requesterHost: hostOf(url.searchParams.get('request_uri')) };
		}
		if (parsed.type === 'credential_offer' && url.search) {
			return { kind: 'credential_offer', search: url.search, requesterHost: offerIssuerHost(url) };
		}
	}
	return null;
}