import type {
	ParsedCredential,
	VerifiableCredentialFormat,
} from 'wallet-common';

/**
 * A string selects an object key, a number
 * selects a list item by index, and `null` selects every list item.
 */
export type ClaimPath = (string | number | null)[];

export type DiffInput = {
	format: VerifiableCredentialFormat;
	parsedCredential: ParsedCredential;
};

export type DiffError =
	| 'format-mismatch'
	| 'type-mismatch'
	| 'issuer-mismatch'
	| 'unsupported-format';
