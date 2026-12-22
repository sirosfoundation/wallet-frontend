import { describe, expect, it } from 'vitest';
import {
	isPlainList,
	isPlainObject,
	sameKindOrMissing,
	sameList,
	sameValue,
} from './compare';

describe('sameKindOrMissing', () => {
	const isString = (value: unknown) => typeof value === 'string';

	it('is true when both sides are of the kind', () => {
		expect(sameKindOrMissing('a', 'b', isString)).toBe(true);
	});

	it('is true when one side is of the kind and the other is missing', () => {
		expect(sameKindOrMissing('a', undefined, isString)).toBe(true);
		expect(sameKindOrMissing(undefined, 'b', isString)).toBe(true);
	});

	it('is false when both sides are missing', () => {
		expect(sameKindOrMissing(undefined, undefined, isString)).toBe(false);
	});

	it('is false when one side is of another kind', () => {
		expect(sameKindOrMissing('a', 1, isString)).toBe(false);
		expect(sameKindOrMissing(null, 'b', isString)).toBe(false);
	});
});

describe('isPlainObject', () => {
	it('accepts object literals', () => {
		expect(isPlainObject({})).toBe(true);
		expect(isPlainObject({ a: 1 })).toBe(true);
	});

	it('rejects lists, dates, bytes, null and plain values', () => {
		expect(isPlainObject([])).toBe(false);
		expect(isPlainObject(new Date())).toBe(false);
		expect(isPlainObject(new Uint8Array(1))).toBe(false);
		expect(isPlainObject(null)).toBe(false);
		expect(isPlainObject('a')).toBe(false);
		expect(isPlainObject(undefined)).toBe(false);
	});
});

describe('isPlainList', () => {
	it('accepts lists of strings, numbers, booleans, null and dates', () => {
		expect(isPlainList(['a', 1, true, null, new Date()])).toBe(true);
	});

	it('accepts an empty list', () => {
		expect(isPlainList([])).toBe(true);
	});

	it('rejects lists with objects, lists or bytes', () => {
		expect(isPlainList([{ a: 1 }])).toBe(false);
		expect(isPlainList([['a']])).toBe(false);
		expect(isPlainList([new Uint8Array(1)])).toBe(false);
	});

	it('rejects lists with undefined items', () => {
		expect(isPlainList([undefined])).toBe(false);
	});

	it('rejects values that are not lists', () => {
		expect(isPlainList('a')).toBe(false);
		expect(isPlainList({ 0: 'a' })).toBe(false);
	});
});

describe('sameValue', () => {
	it('compares dates by time', () => {
		expect(sameValue(new Date('2020-01-01'), new Date('2020-01-01'))).toBe(true);
		expect(sameValue(new Date('2020-01-01'), new Date('2020-01-02'))).toBe(false);
	});

	it('compares bytes by content', () => {
		expect(sameValue(new Uint8Array([1, 2]), new Uint8Array([1, 2]))).toBe(true);
		expect(sameValue(new Uint8Array([1, 2]), new Uint8Array([1, 3]))).toBe(false);
		expect(sameValue(new Uint8Array([1, 2]), new Uint8Array([1, 2, 3]))).toBe(false);
	});

	it('compares bytes of views into larger buffers', () => {
		const buffer = new Uint8Array([9, 1, 2, 9]);

		expect(sameValue(buffer.subarray(1, 3), new Uint8Array([1, 2]))).toBe(true);
	});

	it('compares everything else by identity', () => {
		expect(sameValue('a', 'a')).toBe(true);
		expect(sameValue(1, '1')).toBe(false);
		expect(sameValue(NaN, NaN)).toBe(true);
		expect(sameValue({}, {})).toBe(false);
	});

	it('does not treat a date and its ISO string as the same', () => {
		const date = new Date('2020-01-01T00:00:00Z');

		expect(sameValue(date, date.toISOString())).toBe(false);
	});
});

describe('sameList', () => {
	it('is true for lists with the same values in the same order', () => {
		expect(sameList(['a', 1], ['a', 1])).toBe(true);
		expect(sameList([], [])).toBe(true);
	});

	it('compares items with sameValue', () => {
		expect(sameList([new Date('2020-01-01')], [new Date('2020-01-01')])).toBe(true);
	});

	it('is false for a different order or length', () => {
		expect(sameList(['a', 'b'], ['b', 'a'])).toBe(false);
		expect(sameList(['a'], ['a', 'b'])).toBe(false);
	});

	it('is false when a side is not a list', () => {
		expect(sameList(['a'], undefined)).toBe(false);
		expect(sameList(undefined, undefined)).toBe(false);
	});
});
