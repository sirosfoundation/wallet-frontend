/**
 * Joins URL path segments onto a base, regardless of leading or trailing
 * slashes on either side.
 */
export function joinUrl(base: string, ...segments: string[]): string {
	const url = new URL(base);
	url.pathname = [url.pathname, ...segments]
		.flatMap((segment) => segment.split('/'))
		.filter(Boolean)
		.join('/');
	return url.toString();
}
