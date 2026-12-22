import { byteArrayEquals } from './binary';

/**
 * Whether at least one side is of the kind, and the other is too or missing.
 */
export function sameKindOrMissing(
	a: unknown,
	b: unknown,
	is: (value: unknown) => boolean,
): boolean {
	return (
		(is(a) || is(b)) && (a === undefined || is(a)) && (b === undefined || is(b))
	);
}

/**
 * An object literal, not a list, date or bytes.
 */
export function isPlainObject(value: unknown): boolean {
	return (
		typeof value === 'object' &&
		value !== null &&
		!Array.isArray(value) &&
		!(value instanceof Date) &&
		!ArrayBuffer.isView(value)
	);
}

/**
 * A list of strings, numbers, booleans, null or dates.
 */
export function isPlainList(value: unknown): boolean {
	return Array.isArray(value) && value.every((item) =>
		item === null
		|| item instanceof Date
		|| ['string', 'number', 'boolean'].includes(typeof item)
	);
}

/**
 * Dates by time, bytes by content, everything else by identity.
 */
export function sameValue(a: unknown, b: unknown): boolean {
	if (a instanceof Date && b instanceof Date)
		return a.getTime() === b.getTime();

	if (ArrayBuffer.isView(a) && ArrayBuffer.isView(b)) return byteArrayEquals(a, b);

	return Object.is(a, b);
}

/**
 * Same length, and the same value at every position.
 */
export function sameList(a: unknown, b: unknown): boolean {
	return Array.isArray(a)
		&& Array.isArray(b)
		&& a.length === b.length
		&& a.every((item, i) => sameValue(item, b[i]));
}
