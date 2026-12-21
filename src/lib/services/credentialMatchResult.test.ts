import { expect, it } from 'vitest';
import { noMatch } from './credentialMatchResult';

it('names only missing required types, with one label per alternative', () => {
	const pid = { id: 'pid', format: 'dc+sd-jwt', meta: { vct_values: ['PID'] } } as const;
	const missing = [
		{ id: 'ehic', format: 'dc+sd-jwt', meta: { vct_values: ['EHIC', 'EHIC-v2'] } },
		{ id: 'mdl', format: 'mso_mdoc', meta: { doctype_value: 'mDL' } },
		{ id: 'degree', format: 'vc+sd-jwt', meta: { type_values: [['VerifiableCredential', 'Alumni', 'Degree']] } },
	] as Parameters<typeof noMatch>[2];
	const query = { credentials: [pid, ...missing] } as Parameters<typeof noMatch>[0];
	expect(noMatch(query, true, missing)).toMatchObject({
		code: 'INSUFFICIENT_CREDENTIALS', missing_types: ['EHIC', 'mDL', 'Alumni + Degree'],
	});
	const alternatives = { ...query, credential_sets: [{ options: [['pid'], ['mdl']] }] };
	expect(noMatch(alternatives, false, missing).missing_types).toBeUndefined();
});
