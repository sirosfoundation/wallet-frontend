import { describe, expect, it } from 'vitest';
import { createInvitation, invitationToURI } from '@sirosfoundation/wmp-js';
import { isWmpInviteUri, readGroupInvite, InviteError } from './invitation';

const RELAY = 'https://relay.example.org';

function inviteUri(overrides: Partial<Parameters<typeof createInvitation>[0]> = {}, signature = 'sig') {
	const inv = createInvitation({
		provider: 'relay.example.org',
		sender: 'agent-1',
		relay: `${RELAY}/wmp`,
		purpose: 'join',
		session_id: 'ses-group-1',
		label: 'Demo group',
		ttl: 300,
		...overrides,
	});
	inv.signature = signature;
	return invitationToURI(inv);
}

function codeOf(fn: () => unknown): string | undefined {
	try {
		fn();
	} catch (e) {
		return e instanceof InviteError ? e.code : 'other';
	}
	return undefined;
}

describe('isWmpInviteUri', () => {
	it('recognises a wmp://invite URI', () => {
		expect(isWmpInviteUri(inviteUri())).toBe(true);
		expect(isWmpInviteUri('  ' + inviteUri())).toBe(true);
	});

	it('ignores credential offers and other URLs', () => {
		expect(isWmpInviteUri('openid-credential-offer://?credential_offer_uri=x')).toBe(false);
		expect(isWmpInviteUri('https://wallet.example/cb?client_id=a&request_uri=b')).toBe(false);
	});
});

describe('readGroupInvite', () => {
	it('accepts an invitation to an allowed relay', () => {
		const invite = readGroupInvite(inviteUri(), [RELAY]);
		expect(invite.relayUrl).toBe(`${RELAY}/wmp`);
		expect(invite.relayOrigin).toBe(RELAY);
		expect(invite.groupId).toBe('ses-group-1');
		expect(invite.label).toBe('Demo group');
		expect(invite.invitation.nonce).toMatch(/^inv-/);
	});

	it('refuses a relay that is not on the allow-list', () => {
		expect(codeOf(() => readGroupInvite(inviteUri(), ['https://other.example.org']))).toBe('relay_not_allowed');
		expect(codeOf(() => readGroupInvite(inviteUri(), []))).toBe('relay_not_allowed');
	});

	it('refuses a relay without HTTPS (except localhost)', () => {
		expect(codeOf(() => readGroupInvite(inviteUri({ relay: 'http://relay.example.org/wmp' }), ['http://relay.example.org']))).toBe('relay_not_allowed');
		const local = readGroupInvite(inviteUri({ relay: 'http://localhost:8790/wmp' }), ['http://localhost:8790']);
		expect(local.relayOrigin).toBe('http://localhost:8790');
	});

	it('refuses an expired invitation', () => {
		const later = new Date(Date.now() + 10 * 60 * 1000);
		expect(codeOf(() => readGroupInvite(inviteUri({ ttl: 60 }), [RELAY], later))).toBe('expired');
	});

	it('refuses an invitation without a relay', () => {
		expect(codeOf(() => readGroupInvite(inviteUri({ relay: undefined }), [RELAY]))).toBe('no_relay');
	});

	it('refuses purposes the wallet does not support', () => {
		expect(codeOf(() => readGroupInvite(inviteUri({ purpose: 'oid4vci' }), [RELAY]))).toBe('unsupported_purpose');
	});

	it('refuses something that is not an invitation', () => {
		expect(codeOf(() => readGroupInvite('wmp://invite?data=not-base64-json', [RELAY]))).toBe('malformed');
	});

	it('takes no group id for a 1:1 session invitation', () => {
		const invite = readGroupInvite(inviteUri({ purpose: 'session', session_id: undefined }), [RELAY]);
		expect(invite.groupId).toBeUndefined();
	});
});