/**
 * Picking a host.
 *
 * A worker where the environment has one, the page otherwise. The native
 * wrapper will be a third: it implements `ZkpHost` and is chosen the same way,
 * once the wrapper's side of the protocol exists.
 */

import { logger } from '@/logger';
import { ZkpInPageHost } from './hosts/ZkpInPageHost';
import { ZkpWorkerHost } from './hosts/ZkpWorkerHost';
import type { CircuitLoader, ZkpHost } from './types';

export interface CreateZkpHostOptions {
	/** Where the `wasm-pack --target web` module is served. */
	moduleUrl: string;
	/** Creates the worker; absent, or in an environment without workers, the page runs it. */
	createWorker?: () => Worker;
	/** Optional circuit store. By default Rust loads the selected bundled circuit. */
	loadCircuit?: CircuitLoader;
}

export function createZkpHost({ moduleUrl, createWorker, loadCircuit }: CreateZkpHostOptions): ZkpHost {
	const url = new URL(moduleUrl, globalThis.location.href);
	if (url.origin !== globalThis.location.origin) throw new Error('The proof presenter must be served by the wallet');
	moduleUrl = url.href;
	if (createWorker && typeof Worker !== 'undefined') {
		return new ZkpWorkerHost({ moduleUrl, createWorker, loadCircuit });
	}

	// Proving on the main thread freezes the UI for as long as it runs, so say
	// so once rather than leaving it to be discovered.
	logger.warn('[zkp] no Web Worker available: proving will run on the main thread');
	return new ZkpInPageHost({ moduleUrl, loadCircuit });
}
