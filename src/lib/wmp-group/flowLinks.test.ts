import { describe, expect, it } from 'vitest';
import { findFlowLink } from './flowLinks';

const request = 'openid4vp://?client_id=x509_san_dns%3Averifier.example.org&request_uri=https%3A%2F%2Fverifier.example.org%2Frequest%2Fabc';
const offerByRef = 'openid-credential-offer://?credential_offer_uri=https%3A%2F%2Fissuer.example.org%2Foffer%2F42';
const offerByValue = 'openid-credential-offer://?credential_offer=' + encodeURIComponent(JSON.stringify({ credential_issuer: 'https://pid.example.eu', credential_configuration_ids: ['pid'] }));

describe('findFlowLink', () => {
	it('finds a presentation request in a sentence', () => {
		const link = findFlowLink(`Please share your age here: ${request}. Thanks!`);
		expect(link).toEqual({
			kind: 'presentation_request',
			search: new URL(request).search,
			requesterHost: 'verifier.example.org',
		});
	});

	it('finds a presentation request on an https link', () => {
		const link = findFlowLink('https://wallet.example.org/cb?client_id=v&request_uri=https%3A%2F%2Fv.example%2Fr');
		expect(link?.kind).toBe('presentation_request');
		expect(link?.requesterHost).toBe('v.example');
	});

	it('finds credential offers, by reference and by value', () => {
		expect(findFlowLink(offerByRef)).toEqual({ kind: 'credential_offer', search: new URL(offerByRef).search, requesterHost: 'issuer.example.org' });
		expect(findFlowLink(`here you go ${offerByValue}`)?.requesterHost).toBe('pid.example.eu');
	});

	it('ignores plain text and other links', () => {
		expect(findFlowLink('hello, see you on Saturday')).toBeNull();
		expect(findFlowLink('https://example.org/flat-12?photos=1')).toBeNull();
		expect(findFlowLink('https://wallet.example.org/cb?code=abc&state=x')).toBeNull();
		expect(findFlowLink('openid-credential-offer://')).toBeNull();
	});

	it('takes the first flow link when there are several', () => {
		expect(findFlowLink(`${offerByRef} and ${request}`)?.kind).toBe('credential_offer');
	});
});