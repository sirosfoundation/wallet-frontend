import {
	jsonParseTaggedBinary,
	jsonStringifyTaggedBinary,
	toBase64Url,
} from '../utils';
import { knownUserSchema } from './resources';
import type { KnownUser } from './resources';

export type { KnownUser, KnownPasskey } from './resources';

const KNOWN_USERS_KEY = `known_users_v1`;
const knownUsersKey = (userId: string) => `${KNOWN_USERS_KEY}:${userId}`;

/**
 * Lists the accounts used on this device, so they can be offered before
 * anything is unlocked. An entry that can't be read is left out instead of
 * failing the list, so one broken account doesn't hide the others.
 */
export function allKnownUsers(storage: Storage): KnownUser[] {
	return knownUserKeys(storage)
		.map((key) => parseUser(storage.getItem(key)))
		.filter((account): account is KnownUser => account !== null)
		.sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0));
}

/**
 * For callers that only have the WebAuthn user handle, e.g. from a URL.
 */
export function getKnownUserByHandle(
	storage: Storage,
	userHandleB64u: string,
): KnownUser | null {
	return (
		allKnownUsers(storage).find(
			(user) => toBase64Url(user.userHandle) === userHandleB64u,
		) ?? null
	);
}

/**
 * Looks up one account, for what's needed before it's unlocked, like the
 * passkeys to prompt with. Unknown and unreadable accounts both return
 * `null`, since either way there's nothing the caller can use.
 */
export function getKnownUser(
	storage: Storage,
	userId: string,
): KnownUser | null {
	const key = knownUsersKey(userId);

	const account = parseUser(storage.getItem(key));

	return account;
}

/**
 * Saves an account under its own entry, so it can be replaced or forgotten
 * without touching the other accounts on this device.
 */
export function writeKnownUser(storage: Storage, account: KnownUser) {
	storage.setItem(
		knownUsersKey(account.userId),
		jsonStringifyTaggedBinary(account),
	);
}

/**
 * Changes part of an account without the caller needing the rest of it.
 * Returns `false` if the account isn't known, so nothing gets created half-filled.
 */
export function updateKnownUser(
	storage: Storage,
	userId: string,
	update: (account: KnownUser) => KnownUser,
): boolean {
	const account = getKnownUser(storage, userId);
	if (!account) return false;

	writeKnownUser(storage, update(account));
	return true;
}

/**
 * Forgets one account on this device.
 */
export function deleteKnownUser(storage: Storage, userId: string) {
	storage.removeItem(knownUsersKey(userId));
}

/**
 * Forgets every account on this device.
 */
export function clearAllKnownUsers(storage: Storage) {
	knownUserKeys(storage).forEach((key) => storage.removeItem(key));
}

function knownUserKeys(storage): string[] {
	return Array.from({ length: storage.length }, (_, i) =>
		storage.key(i),
	).filter(
		(key): key is string => key?.startsWith(`${KNOWN_USERS_KEY}:`) ?? false,
	);
}

function parseUser(raw: string | null) {
	try {
		const json = jsonParseTaggedBinary(raw);

		return knownUserSchema.parse(json);
	} catch {
		return null;
	}
}
