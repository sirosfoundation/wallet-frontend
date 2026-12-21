import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { JsonViewer } from './JsonViewer';

vi.mock('react-i18next', () => ({
	useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

vi.mock('wallet-common', () => ({
	formatDate: (value: Date) => `formatted:${value.toISOString()}`,
}));

const toggle = (name: RegExp) => fireEvent.click(screen.getByRole('button', { name }));

describe('JsonViewer', () => {
	describe('primitives', () => {
		it('renders a number', () => {
			render(<JsonViewer name="count" value={42} />);

			expect(screen.getByText('"count":')).toBeInTheDocument();
			expect(screen.getByText('42')).toBeInTheDocument();
		});

		it.each([
			[true, 'true'],
			[false, 'false'],
		])('renders the boolean %s', (value, expected) => {
			render(<JsonViewer name="flag" value={value} />);

			expect(screen.getByText(expected)).toBeInTheDocument();
		});

		it('renders null as a bare label with no value text', () => {
			const { container } = render(<JsonViewer name="nothing" value={null} />);

			expect(screen.getByText('"nothing":')).toBeInTheDocument();
			expect(container.textContent).toBe('"nothing": ');
		});

		it('renders undefined as a bare label', () => {
			const { container } = render(<JsonViewer name="missing" value={undefined} />);

			expect(container.textContent).toBe('"missing": ');
		});

		it('omits the name when none is given', () => {
			const { container } = render(<JsonViewer value={1} />);

			expect(container.textContent).toBe(': 1');
		});
	});

	describe('strings', () => {
		it('renders a short string in quotes', () => {
			render(<JsonViewer name="vct" value="press-pass" />);

			expect(screen.getByText('"press-pass"')).toBeInTheDocument();
			expect(screen.queryByRole('button')).not.toBeInTheDocument();
		});

		it('truncates a long string and offers to show more', () => {
			const long = 'x'.repeat(150);
			render(<JsonViewer name="blob" value={long} />);

			expect(screen.getByText(`"${'x'.repeat(100)}..."`)).toBeInTheDocument();
			expect(screen.getByRole('button', { name: 'common.showMore' })).toBeInTheDocument();
		});

		it('expands and re-collapses a long string', () => {
			const long = 'y'.repeat(150);
			render(<JsonViewer name="blob" value={long} />);

			toggle(/common.showMore/);
			expect(screen.getByText(`"${long}"`)).toBeInTheDocument();

			toggle(/common.showLess/);
			expect(screen.getByText(`"${'y'.repeat(100)}..."`)).toBeInTheDocument();
		});

		it('does not truncate a string of exactly the limit', () => {
			const exact = 'z'.repeat(100);
			render(<JsonViewer name="blob" value={exact} />);

			expect(screen.getByText(`"${exact}"`)).toBeInTheDocument();
			expect(screen.queryByRole('button')).not.toBeInTheDocument();
		});
	});

	describe('dates', () => {
		it('renders a Date through formatDate', () => {
			const date = new Date('2026-12-21T00:00:00.000Z');
			render(<JsonViewer name="issued" value={date} />);

			expect(screen.getByText(`formatted:${date.toISOString()}`)).toBeInTheDocument();
		});
	});

	describe('arrays', () => {
		it('summarises an array and expands at depth 0', () => {
			render(<JsonViewer name="items" value={['a', 'b']} />);

			expect(screen.getByRole('button', { name: /Array\(2\)/ })).toHaveAttribute(
				'aria-expanded', 'true',
			);
			expect(screen.getByText('"a"')).toBeInTheDocument();
			expect(screen.getByText('"b"')).toBeInTheDocument();
		});

		it('names children by their position', () => {
			render(<JsonViewer name="items" value={['a', 'b']} />);

			expect(screen.getByText('"0":')).toBeInTheDocument();
			expect(screen.getByText('"1":')).toBeInTheDocument();
		});

		it('collapses on click, hiding its children', () => {
			render(<JsonViewer name="items" value={['a']} />);

			toggle(/Array\(1\)/);

			expect(screen.getByRole('button', { name: /Array\(1\)/ }))
				.toHaveAttribute('aria-expanded', 'false');
			expect(screen.queryByText('"a"')).not.toBeInTheDocument();
		});

		it('starts collapsed below depth 0', () => {
			render(<JsonViewer name="items" value={['a']} depth={1} />);

			expect(screen.getByRole('button', { name: /Array\(1\)/ }))
				.toHaveAttribute('aria-expanded', 'false');
		});

		it('renders an empty array', () => {
			render(<JsonViewer name="items" value={[]} />);

			expect(screen.getByRole('button', { name: /Array\(0\)/ })).toBeInTheDocument();
		});
	});

	describe('objects', () => {
		it('summarises an object and expands at depth 0', () => {
			render(<JsonViewer name="claims" value={{ given_name: 'Helen', age: 30 }} />);

			expect(screen.getByRole('button', { name: /Object\(\s*2\)/ })).toHaveAttribute(
				'aria-expanded', 'true',
			);
			expect(screen.getByText('"given_name":')).toBeInTheDocument();
			expect(screen.getByText('"Helen"')).toBeInTheDocument();
			expect(screen.getByText('30')).toBeInTheDocument();
		});

		it('collapses on click', () => {
			render(<JsonViewer name="claims" value={{ a: 1 }} />);

			toggle(/Object\(/);

			expect(screen.queryByText('"a":')).not.toBeInTheDocument();
		});

		it('renders an empty object', () => {
			render(<JsonViewer name="claims" value={{}} />);

			expect(screen.getByRole('button', { name: /Object\(\s*0\)/ })).toBeInTheDocument();
		});
	});

	describe('nesting', () => {
		it('renders nested structures, collapsed below the top level', () => {
			render(
				<JsonViewer
					name="root"
					value={{ nested: { deep: 'value' }, list: [1] }}
				/>,
			);

			// Top level is open; its object and array children are not.
			expect(screen.getByRole('button', { name: /"nested".*Object/ }))
				.toHaveAttribute('aria-expanded', 'false');
			expect(screen.queryByText('"value"')).not.toBeInTheDocument();

			toggle(/"nested".*Object/);
			expect(screen.getByText('"value"')).toBeInTheDocument();
		});

		it('indents children but not the root', () => {
			const { container } = render(<JsonViewer name="root" value={{ a: 1 }} />);

			const root = container.firstElementChild!;
			expect(root.className).not.toContain('pl-4');
			expect(within(root as HTMLElement).getByText('"a":').closest('div')!.className)
				.toContain('pl-4');
		});

		it('keeps sibling expansion state independent', () => {
			render(<JsonViewer name="root" value={{ one: [1], two: [2] }} />);

			toggle(/"one".*Array/);

			expect(screen.getByRole('button', { name: /"one".*Array/ }))
				.toHaveAttribute('aria-expanded', 'true');
			expect(screen.getByRole('button', { name: /"two".*Array/ }))
				.toHaveAttribute('aria-expanded', 'false');
		});
	});
});
