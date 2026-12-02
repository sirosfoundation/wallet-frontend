import { parseInvitationURI, isInvitationExpired, type Invitation } from '@sirosfoundation/wmp-js';

/** Why a scanned invitation cannot be used. */
export type InviteErrorCode =
	| 'malformed'
	| 'expired'
	| 'unsupported_purpose'
	| 'no_relay'
	| 'relay_not_allowed';

export class InviteError extends Error {
	constructor(public readonly code: InviteErrorCode, message: string) {
		super(message);
		this.name = 'InviteError';
	}
}

/** A validated invitation, ready to join. */
export type GroupInvite = {
	invitation: Invitation;
	/** The relay's WMP endpoint (the invitation's `relay`, e.g. https://host/wmp). */
	relayUrl: string;
	/** The relay's origin (shown to the person, and checked against the allow-list). */
	relayOrigin: string;
	/** The group to join: the invitation's session (purpose "join"), if any. */
	groupId?: string;
	/** The inviter's label, for display only. */
	label?: string;
	expiresAt: Date;
};

/** The purposes this wallet accepts: joining a group, or a 1:1 session. */
const ACCEPTED_PURPOSES = ['join', 'session'];

export { isWmpInviteUri } from './inviteUri';

/**
 * Parse and check a scanned invitation before anything is contacted.
 *
 * The invitation names its own relay, so a QR code alone could point the
 * wallet anywhere: only relays in `allowedRelays` (origins) are accepted.
 * The detached signature is not verified here (wmp-js leaves it to the
 * caller, and the inviter's key discovery is not settled yet); the relay
 * still refuses an unknown, used or expired nonce.
 */
export function readGroupInvite(scanned: string, allowedRelays: string[], now: Date = new Date()): GroupInvite {
	let invitation: Invitation;
	try {
		invitation = parseInvitationURI(scanned.trim());
	} catch (e) {
		throw new InviteError('malformed', `The QR code is not a valid WMP invitation (${(e as Error).message}).`);
	}

	const purpose = invitation.purpose ?? 'session';
	if (!ACCEPTED_PURPOSES.includes(purpose)) {
		throw new InviteError('unsupported_purpose', `This invitation is for "${purpose}", which the wallet does not support yet.`);
	}

	const expiresAt = new Date(invitation.expires_at);
	if (Number.isNaN(expiresAt.getTime()) || expiresAt <= now || isInvitationExpired(invitation)) {
		throw new InviteError('expired', 'This invitation has expired. Ask for a new one.');
	}

	if (!invitation.relay) {
		throw new InviteError('no_relay', 'This invitation names no relay to join through.');
	}
	let relay: URL;
	try {
		relay = new URL(invitation.relay);
	} catch {
		throw new InviteError('no_relay', 'This invitation names an invalid relay address.');
	}
	const isLocal = relay.hostname === 'localhost' || relay.hostname === '127.0.0.1';
	if (relay.protocol !== 'https:' && !(isLocal && relay.protocol === 'http:')) {
		throw new InviteError('relay_not_allowed', 'This invitation names a relay without HTTPS.');
	}
	if (!allowedRelays.includes(relay.origin)) {
		throw new InviteError('relay_not_allowed', `This wallet is not set up to join groups on ${relay.host}.`);
	}

	return {
		invitation,
		relayUrl: relay.toString().replace(/\/$/, ''),
		relayOrigin: relay.origin,
		groupId: purpose === 'join' ? invitation.session_id : undefined,
		label: invitation.label,
		expiresAt,
	};
}