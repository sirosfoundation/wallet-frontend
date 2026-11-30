import { jsonParseTaggedBinary, jsonStringifyTaggedBinary } from '../utils';
import { knownAccountSchema } from './resources';
import type { KnownAccount } from './resources';

const KNOWN_ACCOUNTS_KEY = `known_accounts_v1`;
const knownAccountsKey = (userId: string) => `${KNOWN_ACCOUNTS_KEY}:${userId}`;

/**
 * Lists the accounts used on this device, so they can be offered before
 * anything is unlocked. An entry that can't be read is left out instead of
 * failing the list, so one broken account doesn't hide the others.
 */
export function allKnownAccounts(storage: Storage): KnownAccount[] {
	return knownAccountKeys(storage)
		.map((key) => parseAccount(storage.getItem(key)))
		.filter((account): account is KnownAccount => account !== null);
}

/**
 * Looks up one account, for what's needed before it's unlocked, like the
 * passkeys to prompt with. Unknown and unreadable accounts both return
 * `null`, since either way there's nothing the caller can use.
 */
export function getKnownAccount(
	storage: Storage,
	userId: string,
): KnownAccount | null {
	const key = knownAccountsKey(userId);

	const account = parseAccount(storage.getItem(key));

	return account;
}

/**
 * Saves an account under its own entry, so it can be replaced or forgotten
 * without touching the other accounts on this device.
 */
export function writeKnownAccount(storage: Storage, account: KnownAccount) {
	storage.setItem(
		knownAccountsKey(account.userId),
		jsonStringifyTaggedBinary(account),
	);
}

/**
 * Changes part of an account without the caller needing the rest of it.
* Returns `false` if the account isn't known, so nothing gets created half-filled.
*/
export function updateKnownAccount(
	storage: Storage,
	userId: string,
	update: (account: KnownAccount) => KnownAccount,
): boolean {
	const account = getKnownAccount(storage, userId);
	if (!account) return false;

	writeKnownAccount(storage, update(account));
	return true;
}

/**
 * Forgets one account on this device.
 */
export function deleteKnownAccount(storage: Storage, userId: string) {
	storage.removeItem(knownAccountsKey(userId));
}

/**
 * Forgets every account on this device.
 */
export function clearAllKnownAccounts(storage: Storage) {
	knownAccountKeys(storage).forEach((key) => storage.removeItem(key));
}

function knownAccountKeys(storage): string[] {
	return Array.from({ length: storage.length }, (_, i) =>
		storage.key(i),
	).filter(
		(key): key is string => key?.startsWith(`${KNOWN_ACCOUNTS_KEY}:`) ?? false,
	);
}

function parseAccount(raw: string | null) {
	try {
		const json = jsonParseTaggedBinary(raw);

		return knownAccountSchema.parse(json);
	} catch {
		return null;
	}
}
