// Copyright 2026 SIROS Foundation. BSD 2-Clause License.

/** Preserve the browser's serialized origin for the signed request and the reply. */
export function requireWebOrigin(value: string) {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new Error('Invalid website origin');
	}
	if (url.protocol !== 'https:' || url.origin !== value) throw new Error('Invalid website origin');
}
