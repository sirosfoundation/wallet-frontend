/**
 * The in-page host: the presenter on the main thread.
 *
 * Proving is seconds of arithmetic over hundreds of megabytes, so this host
 * blocks the UI for as long as it runs. It is the fallback for an environment
 * with no worker — and the host a test drives — not the one a phone should use.
 */

import { completePresentation, preparePresentation } from '../chain';
import {
	loadPresenterModule,
	type Provers,
	type ZkpPresenterModule,
} from '../presenterModule';
import { fetchArtifacts, type ArtifactFetcher } from '../resources';
import type {
	DeviceSigner,
	ZkpArtifactSource,
	ZkpHost,
	ZkpPresentationRequest,
	ZkpPresentationResult,
} from '../types';
import type { StatelessExport } from '../workerProtocol';

export interface ZkpInPageHostOptions {
	/** Where the `wasm-pack --target web` module is served. */
	moduleUrl: string;
	/** Injected in tests, so no wasm runtime is needed. */
	loadModule?: (url: string) => Promise<ZkpPresenterModule>;
	/** Injected in tests, so no network is needed. */
	fetchArtifacts?: ArtifactFetcher;
}

export class ZkpInPageHost implements ZkpHost {
	readonly name = 'in-page';

	readonly #moduleUrl: string;
	readonly #loadModule: (url: string) => Promise<ZkpPresenterModule>;
	readonly #fetchArtifacts: ArtifactFetcher;

	#module?: ZkpPresenterModule;
	#provers?: Provers;

	constructor(options: ZkpInPageHostOptions) {
		this.#moduleUrl = options.moduleUrl;
		this.#loadModule = options.loadModule ?? loadPresenterModule;
		this.#fetchArtifacts = options.fetchArtifacts ?? fetchArtifacts;
	}

	async load(source: ZkpArtifactSource): Promise<string[]> {
		const module = await this.#moduleOnce();
		const provers = (this.#provers ??= new module.ZkpProvers());
		const artifacts = await this.#fetchArtifacts(source);

		if (artifacts.longfellow) provers.loadLongfellow(artifacts.longfellow);
		if (artifacts.vega) provers.loadVega(artifacts.vega);

		return provers.systems();
	}

	async systems(): Promise<string[]> {
		return this.#provers?.systems() ?? [];
	}

	async present(
		request: ZkpPresentationRequest,
		sign: DeviceSigner,
	): Promise<ZkpPresentationResult> {
		const module = await this.#moduleOnce();
		const provers = this.#provers;
		if (!provers) {
			throw new Error('the ZKP host has no provers: load the artifacts first');
		}

		const prepared = preparePresentation(module, request);
		const signature = await sign(prepared.dataToSign);
		return completePresentation(provers, prepared, signature);
	}

	async call<T>(fn: StatelessExport, args: unknown[]): Promise<T> {
		const module = await this.#moduleOnce();
		const target = module[fn];
		if (typeof target !== 'function') {
			// An older presenter build, served by a deployment that has not
			// caught up. Saying which export is missing is the difference
			// between a one-line fix and an afternoon.
			throw new Error(
				`the presenter module serves no ${fn}: it is older than this wallet expects`,
			);
		}
		return (target as (...rest: unknown[]) => T)(...args);
	}

	dispose(): void {
		this.#module = undefined;
		this.#provers = undefined;
	}

	async #moduleOnce(): Promise<ZkpPresenterModule> {
		this.#module ??= await this.#loadModule(this.#moduleUrl);
		return this.#module;
	}
}
