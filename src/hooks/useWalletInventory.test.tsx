// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { createElement, type ReactNode } from 'react';
import OpenID4VPContext from '@/context/OpenID4VPContext';
import { renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { initSync } from '@sirosfoundation/siros-wallet-core';
import { useWalletInventory } from './useWalletInventory';

const session = vi.hoisted(() => ({ state: vi.fn() }));
vi.mock('@/context/SessionContext', async () => ({
	default: (await import('react')).createContext({ keystore: {
		isOpen: () => true, getUserHandleB64u: () => 'alice', getCalculatedWalletState: session.state,
	} }),
}));

it('matches a surviving copy without a display card and rechecks withdrawal against the keystore', async () => {
	initSync({ module: readFileSync('vendor/siros-wallet-core/engine_adapter_wasm_bg.wasm') });
	const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
	const header = encode({ alg: 'ES256', typ: 'dc+sd-jwt' });
	const data = (claims = {}) => {
		const payload = encode({ iss: 'https://issuer.example', vct: 'urn:example:pid', given_name: 'Example', ...claims });
		return header + '.' + payload + '.' + Buffer.alloc(64).toString('base64url') + '~';
	};
	const copy = {
		credentialId: 7, batchId: 4, instanceId: 1, format: 'dc+sd-jwt', kid: '', data: data(),
	};
	const unavailable = [
		{ ...copy, credentialId: 8, batchId: 5, kid: 'missing-key' },
		{ ...copy, credentialId: 9, batchId: 6, data: data({ exp: 1 }) },
		{ ...copy, credentialId: 10, batchId: 7, data: data({
			status: { status_list: { idx: 0, uri: 'https://issuer.example/list' } },
		}) },
	];
	const state = { credentials: [copy, ...unavailable], presentations: [], keypairs: [] };
	session.state.mockReturnValue(state);
	const view = renderHook(useWalletInventory);
	const inventory = await view.result.current();
	const query = { credentials: [{
		id: 'pid', format: 'dc+sd-jwt', meta: { vct_values: ['urn:example:pid'] }, require_cryptographic_holder_binding: false,
	}] } as Parameters<typeof inventory.match>[0];
	const selection = inventory.match(query);
	expect(selection.matches).toEqual([{ input_descriptor_id: 'pid', credential_id: '4', format: 'dc+sd-jwt' }]);
	expect(selection.resolve('pid', 4).credentialId).toBe(7);
	const brokenFirst = { ...copy, credentialId: 6, instanceId: 0, data: 'unreadable' };
	session.state.mockReturnValue({ ...state, credentials: [brokenFirst, ...state.credentials] });
	expect(inventory.match(query).resolve('pid', 4).credentialId).toBe(7);
	expect(inventory.read().credentials?.filter(c => c.usable).map(c => c.id)).toEqual(['7']);
	session.state.mockReturnValue({ ...state, credentials: unavailable });
	expect(() => selection.resolve('pid', 4)).toThrow('Wallet selection changed');
	expect(inventory.match(query).matches).toEqual([]);
	view.unmount();
});

it('uses the host metadata cache for matching and declines stale reviews and callbacks', async () => {
	initSync({ module: readFileSync('vendor/siros-wallet-core/engine_adapter_wasm_bg.wasm') });
	const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
	const vct = 'urn:example:pid';
	const base = 'https://issuer.example/base';
	const data = [encode({ alg: 'ES256', typ: 'dc+sd-jwt' }), encode({ vct, given_name: 'Example' }),
		Buffer.alloc(64).toString('base64url')].join('.') + '~';
	session.state.mockReturnValue({
		credentials: [{ credentialId: 7, batchId: 4, instanceId: 1, format: 'dc+sd-jwt', kid: '', data }],
		presentations: [], keypairs: [],
	});
	const types: { key: string; text: string }[] = [];
	const matching = {
		metadata: () => ({ type_metadata: JSON.stringify({ vct, extends: base }) }),
		documents: () => ({ types }),
	};
	const hook = renderHook(useWalletInventory, { wrapper: ({ children }: { children: ReactNode }) =>
		createElement(OpenID4VPContext.Provider, { value: { matching } }, children),
	});
	const open = hook.result.current;
	const inventory = await open();
	const query = { credentials: [{
		id: 'pid', format: 'dc+sd-jwt', meta: { vct_values: [vct] }, require_cryptographic_holder_binding: false,
	}] } as Parameters<typeof inventory.match>[0];
	expect(inventory.match(query).matches).toEqual([]);
	types.push({ key: base, text: JSON.stringify({ vct: base }) });
	expect(inventory.match(query).resolve('pid', 4).credentialId).toBe(7);
	const before = inventory.operation({ fetch: vi.fn(), pdp: { evaluate: vi.fn(), resolve: vi.fn() } })
		.reading();
	types[0].text = JSON.stringify({ vct: base, display: [{ locale: 'en', name: 'Updated' }] });
	expect(() => before.check(['7'])).toThrow('Review metadata changed');
	types.splice(0);
	expect(inventory.match(query).matches).toEqual([]);
	hook.unmount();
	await expect(open()).rejects.toThrow();
});
