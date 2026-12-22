// Copyright 2026 SIROS Foundation. BSD 2-Clause License.
import { expect, it, vi } from 'vitest';
import type { ReviewScreen, WalletHost } from '@sirosfoundation/siros-wallet-core';
import type { WalletInventory } from './inventory';
import { present, type PresentationServices } from './present';

const engine = vi.hoisted(() => ({ run: vi.fn(), remote: vi.fn(), cancel: vi.fn(async () => true) }));
vi.mock('@sirosfoundation/siros-wallet-core', () => ({
	default: vi.fn(),
	WasmEngine: class {
		constructor(private options: { host: WalletHost }) {}
		wallet() {
			return { present: () => engine.run(this.options.host), presentRemote: engine.remote, cancel: engine.cancel, free() {} };
		}
		free() {}
	},
}));

function fixture() {
	const controller = new AbortController();
	const check = vi.fn();
	const operation = { candidates: vi.fn(), refresh: vi.fn(), reading: vi.fn(() => ({ result: {}, check })) };
	const inventory = { account: 'alice', check: vi.fn(), operation: () => operation } as unknown as WalletInventory;
	const seed = new Uint8Array(16).fill(11);
	const job = new Uint8Array([17]);
	const provider = {
		proofSystems: ['v2'],
		available: (id: string) => id === 'chosen',
		seed: vi.fn(async () => seed),
		prove: vi.fn(async () => new Uint8Array([23])),
		close: vi.fn(),
	};
	const openProofs = vi.fn(() => provider);
	const save = vi.fn();
	const services = {
		signal: controller.signal, openProofs, save,
		review: () => ({ plan: 0, slots: [[0]] }), authenticate: vi.fn(),
	} as unknown as PresentationServices;
	const start = () => present(inventory, 'openid4vp://', services);
	return { services, inventory, start, controller, check, provider, seed, job, openProofs, save, operation };
}

async function approve(host: WalletHost) {
	const flow_id = 'presentation';
	await host.wallet!({ flow_id });
	await host.review!({
		verifier: { id: 'rp' },
		plans: [{ slots: [{ options: [{ credential_id: 'chosen', format: 'zkp_req' }] }] }],
	} as ReviewScreen);
	await expect(host.seed!('chosen')).rejects.toMatchObject({ declined: true });
	await host.authentication!({ flow_id, need: 'presence' });
	await expect(host.seed!('other')).rejects.toMatchObject({ declined: true });
}

it('opens one provider for this account, guards the selected seed and releases the worker after proof', async () => {
	const { start, controller, provider, seed, job, openProofs, operation, save } = fixture();
	engine.run.mockImplementationOnce(async (host: WalletHost) => {
		await approve(host);
		expect(provider.seed).not.toHaveBeenCalled();
		expect(await host.seed!('chosen')).toEqual(new Uint8Array(16).fill(11));
		expect(await host.prove!(job)).toEqual(new Uint8Array([23]));
		return { status: 'presented', credential_ids: ['chosen'] };
	});
	await start();
	expect(openProofs).toHaveBeenCalledExactlyOnceWith({ account: 'alice', signal: controller.signal });
	expect(operation.reading).toHaveBeenCalledWith({ proofSystems: provider.proofSystems, available: provider.available });
	expect(operation.refresh).toHaveBeenCalledExactlyOnceWith(new Set(['chosen']));
	expect(seed.every(byte => !byte) && job.every(byte => !byte)).toBe(true);
	expect(save).toHaveBeenCalledOnce();
	controller.abort();
	expect(provider.close).toHaveBeenCalledOnce();
});

it('rejects a seed read that completes after withdrawal and clears the returned bytes', async () => {
	const { start, check, provider, seed, save } = fixture();
	engine.run.mockImplementationOnce(async (host: WalletHost) => {
		await approve(host);
		return host.seed!('chosen');
	});
	provider.seed.mockImplementationOnce(async () => {
		check.mockImplementation(() => { throw new Error('withdrawn'); });
		return seed;
	});
	await expect(start()).rejects.toThrow('withdrawn');
	expect(seed.every(byte => !byte)).toBe(true);
	expect(provider.close).toHaveBeenCalledOnce();
	expect(save).not.toHaveBeenCalled();
});

it('terminates an in-flight worker immediately on cancellation and drops a late proof', async () => {
	const { start, controller, provider, job, save } = fixture();
	engine.run.mockImplementationOnce(async (host: WalletHost) => {
		await approve(host);
		await host.seed!('chosen');
		return host.prove!(job);
	});
	provider.prove.mockImplementationOnce(async () => {
		controller.abort();
		expect(provider.close).toHaveBeenCalledOnce();
		return new Uint8Array([42]);
	});
	await expect(start()).rejects.toMatchObject({ name: 'AbortError' });
	expect(job[0]).toBe(0);
	expect(provider.close).toHaveBeenCalledOnce();
	expect(save).not.toHaveBeenCalled();
});

it('never replays a dispatched link locally and never sends DC API through WMP', async () => {
	const { start, services, inventory, save } = fixture();
	const channel = { failed: new AbortController().signal, cancel: vi.fn() };
	services.createRemote = vi.fn().mockResolvedValue(channel);
	engine.remote.mockRejectedValueOnce(new Error('session lost'));
	engine.run.mockClear();
	await expect(start()).rejects.toThrow('session lost');
	expect(engine.remote).toHaveBeenCalledWith('openid4vp://', channel);
	expect(channel.cancel).toHaveBeenCalledOnce();
	expect(engine.run).not.toHaveBeenCalled();
	expect(save).not.toHaveBeenCalled();
	engine.run.mockResolvedValueOnce({ status: 'cancelled' });
	await present(inventory, { verifiedOrigin: 'https://verifier.example', protocol: 'openid4vp', data: '{}' }, services);
	expect(services.createRemote).toHaveBeenCalledOnce();
	expect(engine.run).toHaveBeenCalledOnce();
});
