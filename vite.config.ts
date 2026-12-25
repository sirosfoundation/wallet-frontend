import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import svgr from 'vite-plugin-svgr';
import checker from 'vite-plugin-checker';
import { VitePWA } from 'vite-plugin-pwa';
import tailwindcss from '@tailwindcss/vite';
import { InjectConfigPlugin } from './vite-plugins';

export default defineConfig(async ({ mode, command }) => {
	const env = loadEnv(mode, process.cwd(), '');
	// Only the circuit identifiers enter the base wallet. All proving code loads on approval.
	const pin = readFileSync('.siros-wallet-core-rev', 'utf8').trim();
	if (!/^[a-f0-9]{40}$/.test(pin)) throw new Error('Invalid wallet-core revision');
	const pkg = 'vendor/siros-wallet-core/package.json';
	const version = existsSync(pkg) && JSON.parse(readFileSync(pkg, 'utf8')).version;
	const local = command === 'serve' && !process.env.CI && version === '0.0.0-local';
	if (!local && version !== `0.0.0-${pin}`) {
		throw new Error('Run pnpm wallet-core to stage the pinned wallet engine');
	}
	const revision = local ? 'local' : pin;
	const manifest = resolve('public/wallet-prover', revision, 'systems.js');
	const systems = existsSync(manifest) ? (await import(pathToFileURL(manifest).href)).proofSystems : [];

	mkdirSync(resolve('public'), { recursive: true });

	// each build gets a unique ID with UTC timestamp
	const buildId = [
		process.env.npm_package_version,
		Date.now().toString(),
	].join('--');

	return {
		base: './',
		define: {
			'import.meta.env.SIROS_CORE_REVISION': JSON.stringify(revision),
			'import.meta.env.SIROS_PROOF_SYSTEMS': JSON.stringify(systems),
			'import.meta.env.VITE_APP_VERSION': JSON.stringify(process.env.npm_package_version),
			'import.meta.env.VITE_BUILD_ID': JSON.stringify(buildId)
		},
		plugins: [
			InjectConfigPlugin(env),
			react(),
			tailwindcss(),
			svgr(),
			checker({
				eslint: {
					lintCommand: 'eslint "./src/**/*.{js,jsx,ts,tsx}"',
				}
			}),
			VitePWA({
				registerType: 'autoUpdate',
				injectRegister: null,
				srcDir: 'src',
				filename: 'service-worker.js', // Custom service worker (MUST exist in `src/`)
				strategies: 'injectManifest', // Uses `src/service-worker.js` for caching
				manifest: false, // Vite will use `public/manifest.json` automatically
				injectManifest: {
					globPatterns: ['**/*.{js,css,html,ico,jpg,jpeg,png,svg,webp,woff,woff2,wasm}'],
					globIgnores: ['wallet-prover/**'],
					maximumFileSizeToCacheInBytes: env.GENERATE_SOURCEMAP === 'true' ? 16 * 1024 * 1024 : 8 * 1024 * 1024,
					additionalManifestEntries: [
						{ url: './manifest.json', revision: env.BRANDING_HASH },
					],
				},
			}),

		],
		resolve: {
			alias: {
				'@': '/src',
			},
		},
		server: {
			host: true,
			port: 3000,
		},
		preview: {
			host: true,
			port: 3000,
		},
		build: {
			manifest: true,
			sourcemap: true,
			minify: mode === 'production',
		},
	}
});
