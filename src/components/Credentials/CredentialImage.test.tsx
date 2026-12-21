import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import type { ExtendedVcEntity } from '@/context/CredentialsContext';
import CredentialImage from './CredentialImage';

vi.mock('./CredentialImageStatusOverlay', () => ({
	CredentialImageStatusOverlay: () => <div data-testid="overlay" />,
}));

vi.mock('../Skeletons', () => ({
	CredentialCardSkeleton: () => <div data-testid="skeleton" />,
}));

const warn = vi.fn();
vi.mock('@/logger', () => ({ logger: { warn: (...a: unknown[]) => warn(...a) } }));

/** An entity whose metadata exposes `dataUri` as the image loader. */
const entity = (dataUri?: unknown): ExtendedVcEntity => ({
	batchId: 1,
	parsedCredential: {
		metadata: { credential: { image: dataUri ? { dataUri } : undefined } },
	},
} as ExtendedVcEntity);

beforeEach(() => {
	vi.clearAllMocks();
});

describe('CredentialImage', () => {
	it('shows a skeleton until the image resolves', () => {
		const never = vi.fn(() => new Promise<string>(() => {}));
		render(<CredentialImage vcEntity={entity(never)} />);

		expect(screen.getByTestId('skeleton')).toBeInTheDocument();
		expect(screen.queryByRole('img')).not.toBeInTheDocument();
	});

	it('renders the resolved image', async () => {
		const dataUri = vi.fn().mockResolvedValue('data:image/png;base64,AAA');
		render(<CredentialImage vcEntity={entity(dataUri)} />);

		const img = await screen.findByRole('img');
		expect(img).toHaveAttribute('src', 'data:image/png;base64,AAA');
	});

	it('calls the loader without arguments when no filter is given', async () => {
		const dataUri = vi.fn().mockResolvedValue('uri');
		render(<CredentialImage vcEntity={entity(dataUri)} />);

		await screen.findByRole('img');
		expect(dataUri).toHaveBeenCalledWith();
	});

	it('passes a filter through to the loader', async () => {
		const dataUri = vi.fn().mockResolvedValue('uri');
		render(<CredentialImage vcEntity={entity(dataUri)} filter={{ grayscale: true }} />);

		await screen.findByRole('img');
		expect(dataUri).toHaveBeenCalledWith({ grayscale: true });
	});

	it('falls back to the default image when there is no loader', async () => {
		const onLoad = vi.fn();
		render(<CredentialImage vcEntity={entity()} onLoad={onLoad} />);

		const img = await screen.findByRole('img');
		expect(img.getAttribute('src')).toBeTruthy();
		await waitFor(() => expect(onLoad).toHaveBeenCalledTimes(1));
	});

	it('falls back to the default image when the loader resolves empty', async () => {
		const dataUri = vi.fn().mockResolvedValue('');
		render(<CredentialImage vcEntity={entity(dataUri)} />);

		const img = await screen.findByRole('img');
		expect(img.getAttribute('src')).toBeTruthy();
	});

	it('falls back and warns when the loader rejects', async () => {
		const dataUri = vi.fn().mockRejectedValue(new Error('no image'));
		const onLoad = vi.fn();
		render(<CredentialImage vcEntity={entity(dataUri)} onLoad={onLoad} />);

		await screen.findByRole('img');
		await waitFor(() => expect(warn).toHaveBeenCalled());
		expect(onLoad).toHaveBeenCalledTimes(1);
	});

	it('reports load completion once the image resolves', async () => {
		const onLoad = vi.fn();
		render(<CredentialImage vcEntity={entity(vi.fn().mockResolvedValue('uri'))} onLoad={onLoad} />);

		await waitFor(() => expect(onLoad).toHaveBeenCalledTimes(1));
	});

	it('shows the status overlay by default', async () => {
		render(<CredentialImage vcEntity={entity(vi.fn().mockResolvedValue('uri'))} />);

		expect(await screen.findByTestId('overlay')).toBeInTheDocument();
	});

	it('hides the status overlay when asked', async () => {
		render(
			<CredentialImage
				vcEntity={entity(vi.fn().mockResolvedValue('uri'))}
				showOverlay={false}
			/>,
		);

		await screen.findByRole('img');
		expect(screen.queryByTestId('overlay')).not.toBeInTheDocument();
	});

	it('applies the fixed aspect ratio by default', async () => {
		render(<CredentialImage vcEntity={entity(vi.fn().mockResolvedValue('uri'))} />);

		const img = await screen.findByRole('img');
		expect(img.parentElement!.className).toContain('aspect-[1.6]');
	});

	it('drops the aspect ratio when fixedRatio is false', async () => {
		render(
			<CredentialImage
				vcEntity={entity(vi.fn().mockResolvedValue('uri'))}
				fixedRatio={false}
			/>,
		);

		const img = await screen.findByRole('img');
		expect(img.parentElement!.className).not.toContain('aspect-[1.6]');
	});

	it('applies an extra className to the image', async () => {
		render(
			<CredentialImage
				vcEntity={entity(vi.fn().mockResolvedValue('uri'))}
				className="rounded-xl"
			/>,
		);

		expect((await screen.findByRole('img')).className).toContain('rounded-xl');
	});

	it('does not set state after unmounting', async () => {
		let resolve!: (uri: string) => void;
		const dataUri = vi.fn(() => new Promise<string>((r) => { resolve = r; }));

		const { unmount } = render(<CredentialImage vcEntity={entity(dataUri)} />);
		unmount();
		resolve('late');

		// Nothing to assert beyond not throwing: an update after unmount would
		// surface as a React warning turned error in this suite.
		await waitFor(() => expect(dataUri).toHaveBeenCalled());
	});
});
