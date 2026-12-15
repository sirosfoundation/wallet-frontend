import { beforeEach, describe, expect, it, vi } from 'vitest';

const wasm = vi.hoisted(() => ({
	generateKey: vi.fn(),
	keyAlgorithm: vi.fn(),
}));

// The WASM module itself stays out of the test; the worker drives this stand-in.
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

const posted = vi.fn();

async function send(data: Record<string, unknown>): Promise<unknown> {
	posted.mockClear();
	await (globalThis.onmessage as (e: { data: unknown }) => Promise<void>)({ data });
	return posted.mock.calls[0][0];
}

describe('wscd worker', () => {
	beforeEach(async () => {
		vi.stubGlobal('postMessage', posted);
		await import('./worker');
	});

	it('generates a key for the requested algorithm', async () => {
		wasm.generateKey.mockResolvedValue('kid-1');

		await expect(send({ id: 1, action: 'generate_key', algorithm: 'ES384' })).resolves.toEqual({
			id: 1,
			result: 'kid-1',
		});
		expect(wasm.generateKey).toHaveBeenCalledWith('ES384');
	});

	it('answers the algorithm of a key', async () => {
		wasm.keyAlgorithm.mockResolvedValue('ES384');

		await expect(send({ id: 2, action: 'key_algorithm', kid: 'kid-1' })).resolves.toEqual({
			id: 2,
			result: 'ES384',
		});
		expect(wasm.keyAlgorithm).toHaveBeenCalledWith('kid-1');
	});
});
