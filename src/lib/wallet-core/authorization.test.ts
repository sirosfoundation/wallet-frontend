import { afterEach, expect, it, vi } from 'vitest';
import { authorizeInWindow, isAuthorizationReturn } from './authorization';

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	sessionStorage.clear();
	window.history.replaceState({}, '', '/');
});

function authorize() {
	vi.useFakeTimers();
	const child = {
		opener: window as Window | null,
		sessionStorage,
		location: { href: 'about:blank', replace(href: string) { this.href = href; } },
		close: vi.fn(),
	};
	vi.spyOn(window, 'open').mockReturnValue(child as unknown as Window);
	const controller = new AbortController();
	const redirect = window.location.origin + '/cb';
	const result = authorizeInWindow('https://issuer.example/authorize', redirect, controller.signal);
	return { child, controller, redirect, result };
}

it('keeps the issuer isolated and returns the original URL only on the wallet callback path', async () => {
	const { child, redirect, result } = authorize();
	expect(child.opener).toBeNull();
	child.location.href = window.location.origin + '/other?code=unrelated';
	await vi.advanceTimersByTimeAsync(250);
	expect(child.close).not.toHaveBeenCalled();
	const url = redirect + '?code=a%2Bb&state=state&iss=https%3A%2F%2Fissuer.example';
	child.location.href = url;
	window.history.replaceState({}, '', url);
	expect(isAuthorizationReturn()).toBe(true);
	await vi.advanceTimersByTimeAsync(250);
	await expect(result).resolves.toBe(url);
	expect(child.close).toHaveBeenCalledOnce();
	expect(vi.getTimerCount()).toBe(0);
});

it('cancels the authorization window when the wallet session ends', async () => {
	const { controller, result, child } = authorize();
	controller.abort();
	await expect(result).rejects.toMatchObject({ declined: true });
	expect(child.close).toHaveBeenCalledOnce();
	expect(vi.getTimerCount()).toBe(0);
});
