import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WscdPlugin } from '../resources';
import type { AuthFactor, WscdEligibilityRequirements } from '../types';
import { WscdManagerInPageHost } from './WscdManagerInPageHost';

// Controls the RP id the host compares webauthn factors against.
const wasm = vi.hoisted(() => ({
	generateKey: vi.fn(),
	keyAlgorithm: vi.fn(),
}));

// The WASM module itself stays out of the test; the host drives this stand-in.
vi.mock('@sirosfoundation/wscd-manager-wasm', () => ({
	default: vi.fn().mockResolvedValue(undefined),
	WscdManagerJs: class {
		generateKey = wasm.generateKey;
		keyAlgorithm = wasm.keyAlgorithm;
	},
}));
vi.mock('@sirosfoundation/wscd-manager-wasm/siros_wscd_manager_bg.wasm?url', () => ({
	default: 'wasm-url',
}));

vi.mock('@/config', () => ({
	WEBAUTHN_RPID: 'wallet.example.com',
	LOG_LEVEL: 'debug',
}));

const RPID = 'wallet.example.com';

function requirements(
	overrides: Partial<WscdEligibilityRequirements> = {},
): WscdEligibilityRequirements {
	return {
		plugin: WscdPlugin.SOFTKEY,
		factors: [{ kind: 'none' }],
		...overrides,
	};
}

describe('WscdManagerInPageHost', () => {
	let host: WscdManagerInPageHost;

	beforeEach(() => {
		host = new WscdManagerInPageHost();
	});

	describe('isAvailable', () => {
		it('is always available', async () => {
			await expect(host.isAvailable()).resolves.toBe(true);
		});
	});

	describe('isEligible', () => {
		it('supports every plugin', async () => {
			for (const plugin of Object.values(WscdPlugin)) {
				await expect(host.isEligible(requirements({ plugin }))).resolves.toBe(
					true,
				);
			}
		});

		it('satisfies the none and opaque-pin factors', async () => {
			await expect(
				host.isEligible(
					requirements({ factors: [{ kind: 'none' }, { kind: 'opaque-pin' }] }),
				),
			).resolves.toBe(true);
		});

		it('satisfies a webauthn factor bound to its own RP id', async () => {
			await expect(
				host.isEligible(
					requirements({ factors: [{ kind: 'webauthn', rpId: RPID }] }),
				),
			).resolves.toBe(true);
		});

		it('rejects a webauthn factor bound to a different RP id', async () => {
			await expect(
				host.isEligible(
					requirements({
						factors: [{ kind: 'webauthn', rpId: 'evil.example.com' }],
					}),
				),
			).resolves.toBe(false);
		});

		it('rejects when any single factor is unsatisfiable', async () => {
			const factors: AuthFactor[] = [
				{ kind: 'none' },
				{ kind: 'webauthn', rpId: 'evil.example.com' },
			];
			await expect(host.isEligible(requirements({ factors }))).resolves.toBe(
				false,
			);
		});

		it('is eligible for a fully-specified valid request', async () => {
			await expect(
				host.isEligible({
					plugin: WscdPlugin.FIDO2,
					factors: [{ kind: 'webauthn', rpId: RPID }, { kind: 'opaque-pin' }],
				}),
			).resolves.toBe(true);
		});
	});

	describe('generateKey', () => {
		it('generates the key for the given algorithm', async () => {
			wasm.generateKey.mockResolvedValue('kid-1');
			await host.initialize();

			await expect(host.generateKey('ES384')).resolves.toBe('kid-1');
			expect(wasm.generateKey).toHaveBeenCalledWith('ES384');
		});
	});

	describe('keyAlgorithm', () => {
		it('answers the algorithm the WASM manager records for the key', async () => {
			wasm.keyAlgorithm.mockResolvedValue('ES384');
			await host.initialize();

			await expect(host.keyAlgorithm('kid-1')).resolves.toBe('ES384');
			expect(wasm.keyAlgorithm).toHaveBeenCalledWith('kid-1');
		});
	});
});
