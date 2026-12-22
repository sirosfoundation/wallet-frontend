// Copyright 2026 SIROS Foundation. BSD 2-Clause License.
import type { WalletNetwork } from '@sirosfoundation/siros-wallet-core';

export type { WalletNetwork };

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
