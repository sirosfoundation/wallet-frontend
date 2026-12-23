import { test, expect, type Page } from '@playwright/test';

test('the foreground wallet handles the request without asking to switch tabs', async ({ context, baseURL }) => {
	const origin = new URL(baseURL!).origin;
	await context.route(url => url.origin !== origin, route => route.abort());

	const first = await context.newPage();
	await first.goto('/login');
	await expectWallet(first);

	const next = await context.newPage();
	const reloaded = first.waitForEvent('load');
	await next.goto('/signup');
	await expectWallet(next);
	await expect(next.locator('input[name=name]')).toBeVisible();
	await reloaded;
	await expect(first.getByRole('button', { name: /log in with a passkey/i })).toBeHidden();

	// Headless Chromium keeps both pages focused and emits no focus event on bringToFront.
	await first.bringToFront();
	await first.evaluate(() => window.dispatchEvent(new Event('focus')));
	await expectWallet(first);
	await expect(first.getByRole('button', { name: /log in with a passkey/i })).toBeVisible();
});

async function expectWallet(page: Page) {
	await expect(page.getByRole('button', { name: /with a Passkey/i }).first()).toBeVisible();
	await expect(page.getByRole('button', { name: 'Take Over' })).toHaveCount(0);
	const locks = await page.evaluate(async () => (await navigator.locks.query()).held ?? []);
	expect(locks.filter(lock => lock.name === 'wallet-active-tab')).toHaveLength(1);
}
