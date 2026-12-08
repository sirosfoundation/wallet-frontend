/**
 * The circuit artifacts.
 *
 * They are tens of megabytes, pinned by digest, and never committed to a
 * repository: `siros-wallet-core/proving/scripts/fetch-artifacts.sh` fetches
 * them, and a deployment serves them beside the app (the realeyes demonstrator
 * serves `public/circuits/mdoc-circuits.zst`). Which URL is a deployment's
 * choice, so this module takes them as configuration and never names a host.
 */

import type { ZkpArtifactSource } from './types';

/** The artifacts a prover loads, as bytes. */
export interface ZkpArtifacts {
	longfellow?: Uint8Array;
	vega?: Uint8Array;
}

/** Fetches the artifacts a source names. Replaceable, so tests need no network. */
export type ArtifactFetcher = (source: ZkpArtifactSource) => Promise<ZkpArtifacts>;

/**
 * Fetches each named artifact, once per URL for the lifetime of the page.
 *
 * The cache holds the bytes rather than the response: a prover loads them more
 * than once over a session (a second host, a reload of the worker), and
 * re-reading tens of megabytes from the HTTP cache is still a copy and a parse.
 */
export function createArtifactFetcher(
	fetchImpl: typeof fetch = fetch,
): ArtifactFetcher {
	const cache = new Map<string, Promise<Uint8Array>>();

	const bytesOf = (url: string): Promise<Uint8Array> => {
		const pending = cache.get(url);
		if (pending) return pending;

		const started = (async () => {
			const response = await fetchImpl(url);
			if (!response.ok) {
				throw new Error(`the circuit artifact at ${url} answered ${response.status}`);
			}
			return new Uint8Array(await response.arrayBuffer());
		})().catch((error) => {
			// A failed fetch must not poison the URL: the artifact may still be
			// deploying, or the device may be offline for a moment.
			cache.delete(url);
			throw error;
		});

		cache.set(url, started);
		return started;
	};

	return async (source) => {
		const [longfellow, vega] = await Promise.all([
			source.longfellowUrl ? bytesOf(source.longfellowUrl) : undefined,
			source.vegaUrl ? bytesOf(source.vegaUrl) : undefined,
		]);
		return {
			...(longfellow ? { longfellow } : {}),
			...(vega ? { vega } : {}),
		};
	};
}

/** The shared fetcher, which is all the app needs. */
export const fetchArtifacts = createArtifactFetcher();
