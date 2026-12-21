import { err, ok, type Result } from '@sirosfoundation/result';
import type {
	ParsedCredential,
} from 'wallet-common';
import type { ClaimPath, DiffError, DiffInput } from './types';
import type { ClaimChange } from './resources';
import { getUserClaims } from './utils';

/**
 * Longer strings (e.g. base64 images) are reported without their values.
 */
const MAX_REPORTED_STRING_LENGTH = 256;

/**
 * Compare the user data of two versions of a credential.
 */
export function diffCredentials(
	before: DiffInput,
	after: DiffInput,
): Result<ClaimChange[], DiffError> {
	if (before.format !== after.format) return err('format-mismatch');

	const beforeMetadata = before.parsedCredential.metadata;
	const afterMetadata = after.parsedCredential.metadata;

	if (
		credentialType(beforeMetadata.credential) !==
		credentialType(afterMetadata.credential)
	) {
		return err('type-mismatch');
	}
	if (beforeMetadata.issuer.id !== afterMetadata.issuer.id) {
		return err('issuer-mismatch');
	}

	const beforeClaims = getUserClaims(
		before.format,
		before.parsedCredential.signedClaims,
	);
	const afterClaims = getUserClaims(
		after.format,
		after.parsedCredential.signedClaims,
	);
	if (!beforeClaims || !afterClaims) return err('unsupported-format');

	const changes: ClaimChange[] = [];
	diffValues([], beforeClaims, afterClaims, changes);
	return ok(changes);
}

/**
 * A batch MUST share one Credential Dataset.
 */
export function assertSameDataset([first, ...rest]: DiffInput[]): void {
	for (const other of rest) {
		const result = diffCredentials(first, other);

		if (result.ok === false) {
			if (result.error === 'unsupported-format') return;
			throw new Error(`Credentials in a batch don't match: ${result.error}`);
		}

		if (result.value.length > 0) {
			throw new Error('Credentials in a batch have different claims');
		}
	}
}

function credentialType(
	credential: ParsedCredential['metadata']['credential'],
): string {
	if ('vct' in credential) return credential.vct;
	if ('doctype' in credential) return credential.doctype;
	return [...credential.type].sort().join(' ');
}

function diffValues(
	path: ClaimPath,
	before: unknown,
	after: unknown,
	changes: ClaimChange[],
): void {
	if (sameKindOrMissing(before, after, Array.isArray)) {
		const beforeList = (before ?? []) as unknown[];
		const afterList = (after ?? []) as unknown[];

		for (let i = 0; i < Math.max(beforeList.length, afterList.length); i++) {
			diffValues([...path, i], beforeList[i], afterList[i], changes);
		}

		return;
	}

	if (sameKindOrMissing(before, after, isPlainObject)) {
		const beforeObject = (before ?? {}) as Record<string, unknown>;
		const afterObject = (after ?? {}) as Record<string, unknown>;

		for (const key of new Set([
			...Object.keys(beforeObject),
			...Object.keys(afterObject),
		])) {
			diffValues([...path, key], beforeObject[key], afterObject[key], changes);
		}

		return;
	}

	if (sameValue(before, after)) return;

	changes.push({
		path,
		before: toReportedValue(before),
		after: toReportedValue(after),
	});
}

/**
 * Whether at least one side is of the kind, and the other is too or missing.
 */
function sameKindOrMissing(
	a: unknown,
	b: unknown,
	is: (value: unknown) => boolean,
): boolean {
	return (
		(is(a) || is(b)) && (a === undefined || is(a)) && (b === undefined || is(b))
	);
}

function isPlainObject(value: unknown): boolean {
	return (
		typeof value === 'object' &&
		value !== null &&
		!Array.isArray(value) &&
		!(value instanceof Date) &&
		!ArrayBuffer.isView(value)
	);
}

function sameValue(a: unknown, b: unknown): boolean {
	if (a instanceof Date && b instanceof Date)
		return a.getTime() === b.getTime();

	if (ArrayBuffer.isView(a) && ArrayBuffer.isView(b)) return sameBytes(a, b);

	return Object.is(a, b);
}

function sameBytes(a: ArrayBufferView, b: ArrayBufferView): boolean {
	if (a.byteLength !== b.byteLength) return false;

	const x = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
	const y = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);

	return x.every((byte, i) => byte === y[i]);
}

/**
 * A small JSON value to store in the change, or undefined to report the path only.
 */
function toReportedValue(value: unknown): ClaimChange['before'] {
	if (value instanceof Date) return value.toISOString();

	if (typeof value === 'string')
		return value.length <= MAX_REPORTED_STRING_LENGTH ? value : undefined;

	if (typeof value === 'number' || typeof value === 'boolean') return value;

	if (value === null) return null;

	return undefined;
}
