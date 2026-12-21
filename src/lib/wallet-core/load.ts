// Copyright 2026 SIROS Foundation. BSD 2-Clause License.
import type { Wallet, WalletHost, WasmEngineConfig } from '@sirosfoundation/siros-wallet-core';

type Core = typeof import('@sirosfoundation/siros-wallet-core');

let loading: Promise<Core> | undefined;

/** One instance per window or worker. A transient load failure may be retried. */
export function loadWalletCore(): Promise<Core> {
	loading ??= Promise.all([
		import('@sirosfoundation/siros-wallet-core'),
		import('@sirosfoundation/siros-wallet-core/engine_adapter_wasm_bg.wasm?url'),
	]).then(async ([core, asset]) => {
		await core.default({ module_or_path: asset.default });
		return core;
	}).catch((error: unknown) => {
		loading = undefined;
		throw error;
	});
	return loading;
}

/** A rejected wallet callback with the cancellation marker understood by Rust. */
export class Declined extends Error {
	readonly declined = true;
}

/** Keep the engine alive until a pending callback or cancellation has settled. */
export async function withWallet<T>(
	WasmEngine: Core['WasmEngine'],
	account: string,
	services: Pick<WasmEngineConfig, 'fetch' | 'pdp'> & { signal: AbortSignal },
	host: WalletHost,
	run: (wallet: Wallet) => Promise<T>,
) {
	const { signal } = services;
	signal.throwIfAborted();
	const engine = new WasmEngine({ host, fetch: services.fetch, pdp: services.pdp });
	try {
		const wallet = engine.wallet(account);
		let cancellation: Promise<unknown> | undefined;
		const cancel = () => { cancellation = wallet.cancel().catch(() => false); };
		signal.addEventListener('abort', cancel, { once: true });
		try {
			return await run(wallet);
		} finally {
			signal.removeEventListener('abort', cancel);
			await cancellation;
			wallet.free();
		}
	} finally {
		engine.free();
	}
}
