/** Whether a scanned string is a WMP invitation (wmp://invite?data=…). Dependency-free, for the QR scanner. */
export function isWmpInviteUri(scanned: string): boolean {
	return /^wmp:\/\/invite\?/i.test(scanned.trim());
}

/**
 * The invitation in something a person pasted: the wmp://invite URI itself,
 * or a wallet join link that carries it (…/groups/join?invite=…). Returns
 * null when there is none.
 */
export function inviteFromPasted(pasted: string): string | null {
	const text = pasted.trim();
	if (isWmpInviteUri(text)) return text;
	try {
		const fromLink = new URL(text).searchParams.get('invite');
		return fromLink && isWmpInviteUri(fromLink) ? fromLink.trim() : null;
	} catch {
		return null;
	}
}