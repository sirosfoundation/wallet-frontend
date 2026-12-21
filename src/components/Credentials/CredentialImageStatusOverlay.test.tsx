import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { TokenStatus } from '@sirosfoundation/token-status-list';
import type { ExtendedVcEntity } from '@/context/CredentialsContext';
import { ReissueNotice } from '@/lib/openid-reissuance/resources';
import { CredentialImageStatusOverlay } from './CredentialImageStatusOverlay';

vi.mock('react-i18next', () => ({
	useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

const getNotice = vi.fn();
vi.mock('@/hooks/useOpenIdReissueNotice', () => ({
	useOpenIdReissuaNotice: () => ({ getNotice }),
}));

const entity = (over: Partial<ExtendedVcEntity> = {}): ExtendedVcEntity => ({
	batchId: 1,
	status: TokenStatus.VALID,
	isExpired: false,
	isBatchExhausted: false,
	isReuseForbidden: false,
	instances: [{ instanceId: 0, sigCount: 0, status: TokenStatus.VALID }],
	...over,
} as ExtendedVcEntity);

beforeEach(() => {
	vi.clearAllMocks();
	getNotice.mockReturnValue(undefined);
});

describe('CredentialImageStatusOverlay', () => {
	it('renders nothing for a healthy credential', () => {
		const { container } = render(<CredentialImageStatusOverlay vcEntity={entity()} />);

		expect(container).toBeEmptyDOMElement();
	});

	it('asks for the notice of this batch', () => {
		render(<CredentialImageStatusOverlay vcEntity={entity({ batchId: 42 })} />);

		expect(getNotice).toHaveBeenCalledWith(42);
	});

	it('shows the label of the most severe status', () => {
		render(<CredentialImageStatusOverlay vcEntity={entity({ isExpired: true })} />);

		expect(screen.getByText('pageCredentials.status.expired.label')).toBeInTheDocument();
	});

	it('shows the short description for a high-severity status', () => {
		render(
			<CredentialImageStatusOverlay vcEntity={entity({ status: TokenStatus.INVALID })} />,
		);

		expect(screen.getByText('pageCredentials.status.invalid.short')).toBeInTheDocument();
	});

	it('dims the card for a high-severity status', () => {
		const { container } = render(
			<CredentialImageStatusOverlay vcEntity={entity({ status: TokenStatus.INVALID })} />,
		);

		expect(container.firstElementChild!.className).toContain('bg-black/50');
	});

	it('omits the short description for a low-severity notice', () => {
		getNotice.mockReturnValue(ReissueNotice.OFFLINE);
		render(<CredentialImageStatusOverlay vcEntity={entity()} />);

		expect(screen.getByText('pageCredentials.status.reissueOffline.label')).toBeInTheDocument();
		expect(screen.queryByText('pageCredentials.status.reissueOffline.short'))
			.not.toBeInTheDocument();
	});

	it('uses a corner pill rather than a dimming layer for a low-severity notice', () => {
		getNotice.mockReturnValue(ReissueNotice.OFFLINE);
		const { container } = render(<CredentialImageStatusOverlay vcEntity={entity()} />);

		expect(container.firstElementChild!.className).not.toContain('bg-black');
		expect(container.querySelector('p')!.className).toContain('absolute');
	});

	it('renders a status icon alongside the label', () => {
		const { container } = render(
			<CredentialImageStatusOverlay vcEntity={entity({ isExpired: true })} />,
		);

		expect(container.querySelector('svg')).toBeInTheDocument();
	});
});
