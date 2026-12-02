import { describe, expect, it } from 'vitest';
import { inviteFromPasted, isWmpInviteUri } from './inviteUri';

const URI = 'wmp://invite?data=eyJub25jZSI6Imludi0xIn0';

describe('isWmpInviteUri', () => {
	it('matches the wmp://invite scheme only', () => {
		expect(isWmpInviteUri(URI)).toBe(true);
		expect(isWmpInviteUri(' WMP://invite?data=x ')).toBe(true);
		expect(isWmpInviteUri('https://example.org/i/abc')).toBe(false);
	});
});

describe('inviteFromPasted', () => {
	it('takes the invite URI as it is', () => {
		expect(inviteFromPasted(`  ${URI}\n`)).toBe(URI);
	});

	it('takes the invite out of a wallet join link', () => {
		const link = `https://wallet.example.org/groups/join?invite=${encodeURIComponent(URI)}`;
		expect(inviteFromPasted(link)).toBe(URI);
	});

	it('refuses anything else', () => {
		expect(inviteFromPasted('')).toBeNull();
		expect(inviteFromPasted('hello')).toBeNull();
		expect(inviteFromPasted('https://relay.example.org/i/abc')).toBeNull();
		expect(inviteFromPasted('https://wallet.example.org/groups/join?invite=https%3A%2F%2Fevil')).toBeNull();
	});
});