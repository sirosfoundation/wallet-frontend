/**
 * Whether two raw entry records hold the same keys and values.
 */
export function sameEntries(
	a: Record<string, string>,
	b: Record<string, string>,
): boolean {
	const keys = Object.keys(a);
	if (keys.length !== Object.keys(b).length) return false;

	return keys.every((key) => a[key] === b[key]);
}
