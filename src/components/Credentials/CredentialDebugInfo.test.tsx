import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { TokenStatus } from '@sirosfoundation/token-status-list';
import type { ExtendedVcEntity, Instance } from '@/context/CredentialsContext';
import { CredentialDebugInfo } from './CredentialDebugInfo';

vi.mock('react-i18next', () => ({
	useTranslation: () => ({
		// Echo interpolation values so the instance summary is assertable.
		t: (key: string, vars?: Record<string, unknown>) =>
			vars ? `${key}:${JSON.stringify(vars)}` : key,
		i18n: { language: 'en' },
	}),
}));

// The dataset view has its own concerns (clipboard, reflow); not under test here.
vi.mock('./CredentialJson', () => ({
	default: () => <div data-testid="credential-json" />,
}));

const instance = (over: Partial<Instance> = {}): Instance => ({
	instanceId: 0,
	credentialId: 100,
	sigCount: 0,
	status: TokenStatus.VALID,
	...over,
} as Instance);

const entity = (over: Partial<ExtendedVcEntity> = {}): ExtendedVcEntity => ({
	batchId: 7,
	format: 'mso_mdoc',
	instances: [instance()],
	status: TokenStatus.VALID,
	isExpired: false,
	isBatchExhausted: false,
	usableInstanceCount: 1,
	parsedCredential: {},
	...over,
} as ExtendedVcEntity);

const valueFor = (label: string) =>
	screen.getByText(label).nextElementSibling?.textContent;

describe('CredentialDebugInfo', () => {
	it('summarises the batch', () => {
		render(<CredentialDebugInfo vcEntity={entity()} />);

		expect(valueFor('pageCredentials.debug.batch')).toBe('7');
		expect(valueFor('pageCredentials.debug.format')).toBe('mso_mdoc');
		expect(valueFor('pageCredentials.debug.usableInstances')).toBe('1');
		expect(valueFor('pageCredentials.debug.batchStatus')).toBe('valid');
		expect(valueFor('pageCredentials.debug.expired')).toBe('false');
		expect(valueFor('pageCredentials.debug.exhausted')).toBe('false');
	});

	it('shows a dash when the format is missing', () => {
		render(<CredentialDebugInfo vcEntity={entity({ format: '' })} />);

		expect(valueFor('pageCredentials.debug.format')).toBe('-');
	});

	it('counts signed instances separately from the total', () => {
		const vcEntity = entity({
			instances: [
				instance({ instanceId: 0, credentialId: 100, sigCount: 1 }),
				instance({ instanceId: 1, credentialId: 101, sigCount: 0 }),
			],
		});
		render(<CredentialDebugInfo vcEntity={vcEntity} />);

		expect(valueFor('pageCredentials.debug.instances'))
			.toContain('"total":2,"signed":1');
	});

	it('reports an unchecked batch status', () => {
		render(<CredentialDebugInfo vcEntity={entity({ status: undefined })} />);

		expect(valueFor('pageCredentials.debug.batchStatus')).toBe('unchecked');
	});

	it('lists one row per instance, ordered by instance id', () => {
		const vcEntity = entity({
			instances: [
				instance({ instanceId: 2, credentialId: 102 }),
				instance({ instanceId: 0, credentialId: 100 }),
				instance({ instanceId: 1, credentialId: 101 }),
			],
		});
		render(<CredentialDebugInfo vcEntity={vcEntity} />);

		const rows = screen.getAllByRole('row').slice(1); // drop the header
		expect(rows.map((r) => within(r).getAllByRole('cell')[0].textContent))
			.toEqual(['0', '1', '2']);
	});

	it('shows each instance status and signature count', () => {
		const vcEntity = entity({
			instances: [instance({ status: TokenStatus.SUSPENDED, sigCount: 3 })],
		});
		render(<CredentialDebugInfo vcEntity={vcEntity} />);

		const cells = within(screen.getAllByRole('row')[1]).getAllByRole('cell');
		expect(cells[2]).toHaveTextContent('suspended');
		expect(cells[3]).toHaveTextContent('3');
	});

	it('shows the status list reference when there is one', () => {
		const vcEntity = entity({
			instances: [instance({ statusList: { uri: 'https://lists.example/1', idx: 12 } })],
		} as Partial<ExtendedVcEntity>);
		render(<CredentialDebugInfo vcEntity={vcEntity} />);

		expect(screen.getByText('https://lists.example/1 #12')).toBeInTheDocument();
	});

	it('shows a dash when an instance has no status list', () => {
		render(<CredentialDebugInfo vcEntity={entity()} />);

		const cells = within(screen.getAllByRole('row')[1]).getAllByRole('cell');
		expect(cells[4]).toHaveTextContent('-');
	});

	it('reports an unchecked instance status', () => {
		render(
			<CredentialDebugInfo vcEntity={entity({ instances: [instance({ status: undefined })] })} />,
		);

		const cells = within(screen.getAllByRole('row')[1]).getAllByRole('cell');
		expect(cells[2]).toHaveTextContent('unchecked');
	});

	it('renders the dataset section', () => {
		render(<CredentialDebugInfo vcEntity={entity()} />);

		expect(screen.getByText('pageCredentials.debug.dataset')).toBeInTheDocument();
		expect(screen.getByTestId('credential-json')).toBeInTheDocument();
	});
});
