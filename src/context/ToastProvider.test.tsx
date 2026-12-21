import React, { useContext } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import ToastContext from './ToastContext';
import { ToastProvider } from './ToastProvider';

vi.mock('react-i18next', () => ({
	useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

const setToast = vi.fn();
vi.mock('./toaster', () => ({ setToast: (...a: unknown[]) => setToast(...a) }));

/** Exposes the context API so tests can raise toasts the way callers do. */
let api: React.ContextType<typeof ToastContext>;
const Probe = () => {
	api = useContext(ToastContext);
	return null;
};

const renderProvider = () =>
	render(<ToastProvider><Probe /></ToastProvider>);

beforeEach(() => {
	vi.clearAllMocks();
	vi.useFakeTimers();
	// jsdom has no rAF under fake timers in this setup; run the callback at once.
	vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
		cb(0);
		return 1;
	});
	vi.stubGlobal('cancelAnimationFrame', () => {});
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe('ToastProvider', () => {
	it('renders no toasts to begin with', () => {
		renderProvider();

		expect(screen.queryByRole('status')).not.toBeInTheDocument();
	});

	it('shows a toast with the translated title and message', () => {
		renderProvider();

		act(() => { api.toast('success'); });

		expect(screen.getByText('toasts.success.title')).toBeInTheDocument();
		expect(screen.getByText('toasts.success.message')).toBeInTheDocument();
	});

	it('prefers the payload over the translations', () => {
		renderProvider();

		act(() => { api.toast('success', { title: 'Saved', message: 'All good' }); });

		expect(screen.getByText('Saved')).toBeInTheDocument();
		expect(screen.getByText('All good')).toBeInTheDocument();
	});

	it('dismisses itself after the type default', () => {
		renderProvider();

		act(() => { api.toast('success'); });
		act(() => { vi.advanceTimersByTime(0); });     // the scheduling tick
		act(() => { vi.advanceTimersByTime(3999); });
		expect(screen.getByRole('status')).toBeInTheDocument();

		act(() => { vi.advanceTimersByTime(1); });
		expect(screen.queryByRole('status')).not.toBeInTheDocument();
	});

	it('honours a duration from the payload', () => {
		renderProvider();

		act(() => { api.toast('success', { duration: 100 }); });
		act(() => { vi.advanceTimersByTime(0); });
		act(() => { vi.advanceTimersByTime(100); });

		expect(screen.queryByRole('status')).not.toBeInTheDocument();
	});

	it('keeps an unsupported-version toast up for longer', () => {
		renderProvider();

		act(() => { api.toast('unsupportedVersion'); });
		act(() => { vi.advanceTimersByTime(4001); });

		expect(screen.getByRole('status')).toBeInTheDocument();
	});

	it('removes a toast when its close button is clicked', () => {
		renderProvider();

		act(() => { api.toast('success'); });
		fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));

		expect(screen.queryByRole('status')).not.toBeInTheDocument();
	});

	it('removes a toast through the context api', () => {
		renderProvider();

		let id!: string;
		act(() => { id = api.toast('success'); });
		act(() => { api.remove(id); });

		expect(screen.queryByRole('status')).not.toBeInTheDocument();
	});

	it('ignores removal of an unknown id', () => {
		renderProvider();

		act(() => { api.toast('success'); });
		act(() => { api.remove('not-a-toast'); });

		expect(screen.getByRole('status')).toBeInTheDocument();
	});

	it('stacks newest first', () => {
		renderProvider();

		act(() => { api.toast('success', { title: 'first' }); });
		act(() => { api.toast('success', { title: 'second' }); });

		const titles = screen.getAllByRole('status').map((n) => n.textContent);
		expect(titles[0]).toContain('second');
		expect(titles[1]).toContain('first');
	});

	it('keeps at most five toasts', () => {
		renderProvider();

		act(() => {
			for (let i = 0; i < 7; i++) api.toast('success', { title: `t${i}` });
		});

		expect(screen.getAllByRole('status')).toHaveLength(5);
		expect(screen.queryByText('t0')).not.toBeInTheDocument();
		expect(screen.getByText('t6')).toBeInTheDocument();
	});

	it('pauses the timer while hovered and resumes on leave', () => {
		renderProvider();

		act(() => { api.toast('success', { duration: 100 }); });
		act(() => { vi.advanceTimersByTime(0); });

		fireEvent.mouseEnter(screen.getByRole('status'));
		act(() => { vi.advanceTimersByTime(1000); });
		expect(screen.getByRole('status')).toBeInTheDocument();

		fireEvent.mouseLeave(screen.getByRole('status'));
		act(() => { vi.advanceTimersByTime(100); });
		expect(screen.queryByRole('status')).not.toBeInTheDocument();
	});

	it('tolerates a mouse leave on a toast with no pending timer', () => {
		renderProvider();

		act(() => { api.toast('success', { duration: 100 }); });
		fireEvent.mouseEnter(screen.getByRole('status'));
		fireEvent.mouseEnter(screen.getByRole('status'));

		expect(screen.getByRole('status')).toBeInTheDocument();
	});

	it('registers an imperative bridge for callers outside React', () => {
		renderProvider();

		expect(setToast).toHaveBeenCalledWith(expect.any(Function));

		act(() => { setToast.mock.calls[0][0]('success', { title: 'from outside' }); });
		expect(screen.getByText('from outside')).toBeInTheDocument();
	});

	it('clears pending timers on unmount', () => {
		const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
		const { unmount } = renderProvider();

		act(() => { api.toast('success'); });
		act(() => { vi.advanceTimersByTime(0); });
		clearTimeoutSpy.mockClear();

		unmount();

		expect(clearTimeoutSpy).toHaveBeenCalled();
	});

	it('styles each toast type differently', () => {
		renderProvider();

		act(() => { api.toast('success', { title: 's' }); });
		act(() => { api.toast('unsupportedVersion', { title: 'u' }); });

		const classes = screen.getAllByRole('status').map((n) => n.className);
		expect(classes.some((c) => c.includes('bg-lm-red'))).toBe(true);
		expect(classes.some((c) => c.includes('bg-lm-green-bg'))).toBe(true);
	});
});
