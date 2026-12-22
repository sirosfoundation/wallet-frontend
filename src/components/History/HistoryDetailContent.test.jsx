import React from 'react';
import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import HistoryDetailContent from './HistoryDetailContent';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: key => key }) }));
vi.mock('wallet-common', () => ({ formatDate: () => 'Dec 22' }));
vi.mock('../../hooks/useScreenType', () => ({ default: () => 'mobile' }));
vi.mock('../Shared/Slider', () => ({
	default: ({ items, renderSlideContent }) => items.map(renderSlideContent),
}));
vi.mock('../Credentials/CredentialImage', () => ({
	default: ({ vcEntity }) => <span>{vcEntity.parsedCredential.title}</span>,
}));
vi.mock('../Credentials/CredentialInfo', () => ({
	default: ({ parsedCredential }) => <span>{parsedCredential.detail}</span>,
}));

const presentation = {
	audience: 'https://verifier.example',
	presentationTimestampSeconds: 100,
};

it('shows who received the presentation and when, even without details', () => {
	render(<HistoryDetailContent historyItem={[{ presentation }]} />);
	expect(screen.getByText('verifier.example')).toBeInTheDocument();
	expect(screen.getByText('Dec 22')).toBeInTheDocument();
	expect(screen.getByText('history.detailsUnavailable')).toBeInTheDocument();
});

it('keeps the original card and details for a readable legacy entry', () => {
	const parsedCredential = { title: 'Identity', detail: 'Shared field' };
	const history = [{ presentation, parsedCredential }];
	render(<HistoryDetailContent historyItem={history} />);
	expect(screen.getByText('Identity')).toBeInTheDocument();
	expect(screen.getByText('Shared field')).toBeInTheDocument();
	expect(screen.queryByText('history.detailsUnavailable')).toBeNull();
});
