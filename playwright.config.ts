import { defineConfig, devices } from '@playwright/test';

// Set E2E_BASE_URL to test an already running wallet instead of starting the dev server.
const baseURL = process.env.E2E_BASE_URL ?? 'http://localhost:3000';

export default defineConfig({
	testDir: './e2e',
	fullyParallel: true,
	forbidOnly: !!process.env.CI,
	retries: process.env.CI ? 2 : 0,
	reporter: process.env.CI ? 'github' : 'list',
	use: {
		baseURL,
		locale: 'en-US',
		trace: 'on-first-retry',
	},
	projects: [
		{ name: 'chromium', use: { ...devices['Desktop Chrome'] } },
		...(process.env.SIROS_WALLET_CORE_DIR && process.env.SIROS_VC_DIR ? [
			{ name: 'firefox', testMatch: '**/zkp-v2.spec.ts', use: { ...devices['Desktop Firefox'] } },
		] : []),
	],
	webServer: process.env.E2E_BASE_URL ? undefined : {
		command: 'pnpm start',
		url: baseURL,
		reuseExistingServer: !process.env.CI,
		timeout: 120_000,
	},
});
