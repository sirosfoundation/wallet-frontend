import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { existsSync } from 'node:fs';
import { resolve } from 'path';

const fixtures = resolve(__dirname, 'vendor/wallet-core-fixtures');

export default defineConfig({
	plugins: [react()],
	resolve: {
		alias: {
			'@': resolve(__dirname, './src'),
		},
	},
	test: {
		globals: true,
		env: !process.env.WALLET_CORE_VECTORS && existsSync(fixtures)
			? { WALLET_CORE_VECTORS: fixtures }
			: {},
		setupFiles: ['./setup-vitest.ts'],
		exclude: [
			'lib/**',
			'node_modules/**',
			// Temporarily excluded: wallet-common/dcql ESM compatibility issue
			// TODO: Re-enable once wallet-common handles ESM deps properly
			'**/CredentialInfo.test.jsx',
		],
		typecheck: {
			enabled: true,
		},
		coverage: {
			provider: 'v8',
			reporter: ['text', 'lcov'],
			reportsDirectory: 'coverage',
			include: [
				'src/**/*.{ts,tsx,js,jsx}',
				'packages/*/src/**/*.{ts,tsx}',
			],
			exclude: [
				'src/**/*.test.{ts,tsx,js,jsx}',
				'src/**/*.d.ts',
				'packages/*/src/**/*.test.{ts,tsx}',
				'packages/*/src/**/*.d.ts',
			],
		},
		projects: [
			{
				extends: true,
				test: {
					name: 'node',
					include: ['**/services/*.test.ts'],
					exclude: ['**/node_modules/**'],
					environment: 'node',
				},
			},
			{
				extends: true,
				test: {
					name: 'dom',
					include: ['**/*.test.{ts,tsx,js,jsx}'],
					exclude: ['**/node_modules/**', '**/services/*.test.ts'],
					environment: 'happy-dom',
				},
			},
		],
	},
});
