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

beforeEach(() => {
	vi.clearAllMocks();
	getNotice.mockReturnValue(undefined);
});

describe('CredentialImageStatusOverlay', () => {
	it('renders nothing for a healthy credential', () => {
		const { container } = render(<CredentialImageStatusOverlay vcEntity={entity()} />);

		expect(container).toBeEmptyDOMElement();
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

	it('omits the short description for a low-severity notice', () => {
		getNotice.mockReturnValue(ReissueNotice.OFFLINE);
		render(<CredentialImageStatusOverlay vcEntity={entity()} />);

		expect(screen.getByText('pageCredentials.status.reissueOffline.label')).toBeInTheDocument();
		expect(screen.queryByText('pageCredentials.status.reissueOffline.short'))
			.not.toBeInTheDocument();
	});
});

function entity(over: Partial<ExtendedVcEntity> = {}): ExtendedVcEntity {
	return {
		batchId: 1,
		status: TokenStatus.VALID,
		isExpired: false,
		isBatchExhausted: false,
		isReuseForbidden: false,
		instances: [{ instanceId: 0, sigCount: 0, status: TokenStatus.VALID }],
		...over,
	} as ExtendedVcEntity;
}
