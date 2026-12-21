import { completePresentation, preparePresentation, type PreparedPresentation } from '../chain';
import {
	callPresenter,
	loadPresenterModule,
	loadSystems,
	type Provers,
	type ZkpPresenterModule,
} from '../presenterModule';
import { fetchArtifacts, type ArtifactFetcher } from '../resources';
import type {
	CircuitLoader,
	DeviceSigner,
	ZkpArtifactSource,
	ZkpHost,
	ZkpPresentationRequest,
	ZkpPresentationResult,
} from '../types';
import type { StatelessExport } from '../workerProtocol';

export interface ZkpInPageHostOptions {
	moduleUrl: string;
	loadCircuit?: CircuitLoader;
	loadModule?: typeof loadPresenterModule;
	loadSystems?: typeof loadSystems;
	fetchArtifacts?: ArtifactFetcher;
}

/** One presenter instance for the main thread or the worker. */
export class ZkpInPageHost implements ZkpHost {
	readonly name = 'in-page';
	readonly #options: ZkpInPageHostOptions;
	#module?: ZkpPresenterModule;
	#provers?: Provers;
	#catalogue: string[] = [];
	#disposed = false;

	constructor(options: ZkpInPageHostOptions) {
		this.#options = options;
	}

	async load(source: ZkpArtifactSource): Promise<string[]> {
		const module = await this.#moduleOnce();
		const provers = (this.#provers ??= new module.ZkpProvers());
		const { moduleUrl, loadSystems: catalogue = loadSystems, fetchArtifacts: fetch = fetchArtifacts } = this.#options;
		if (!source.longfellowUrl && !source.vegaUrl && module.loadProver) {
			this.#catalogue = await catalogue(new URL(moduleUrl, globalThis.location?.href).href);
		} else {
			const artifacts = await fetch(source);
			this.#check();
			if (artifacts.longfellow) provers.loadLongfellow(artifacts.longfellow);
			if (artifacts.vega) provers.loadVega(artifacts.vega);
		}
		return this.systems();
	}

	async systems(): Promise<string[]> {
		this.#check();
		return this.#catalogue.length ? [...this.#catalogue] : this.#provers?.systems() ?? [];
	}

	/** Rust chooses a system using the complete credential, request and verifier offer. */
	begin(request: ZkpPresentationRequest): PreparedPresentation {
		this.#check();
		if (!this.#provers) throw new Error('the ZKP host has no provers: load the artifacts first');
		const pending = preparePresentation(this.#module, request);
		try {
			const system = pending.prepared.system?.();
			if (system && !this.#provers.systems().includes(system)) {
				if (!this.#catalogue.includes(system)) throw new Error('Unsupported proof system');
				pending.circuit = {
					system,
					file: this.#module.circuitFile(system),
					size: this.#module.circuitSize(system),
				};
			}
			return pending;
		} catch (error) {
			pending.prepared.free?.();
			throw error;
		}
	}

	/** Both paths check the archive against the pin built into wallet-core before signing. */
	async supply(pending: PreparedPresentation, bytes?: Uint8Array): Promise<void> {
		this.#check();
		if (!pending.circuit) return;
		const { system } = pending.circuit;
		const module = this.#module;
		const root = new URL(this.#options.moduleUrl, globalThis.location?.href);
		const prover = bytes
			? module.loadProver(system, bytes)
			: await module.obtainProver({ system, mirrors: [new URL('circuits/', root).href] });
		if (this.#disposed) prover.free?.();
		this.#check();
		this.#provers.add(prover);
		delete pending.circuit;
	}

	finish(pending: PreparedPresentation, signature: Uint8Array): ZkpPresentationResult {
		this.#check();
		if (pending.circuit) throw new Error('The selected circuit is unavailable');
		return completePresentation(this.#provers, pending, signature);
	}

	async present(
		request: ZkpPresentationRequest,
		sign: DeviceSigner,
	): Promise<ZkpPresentationResult> {
		const pending = this.begin(request);
		try {
			if (pending.circuit) {
				await this.supply(pending, await this.#options.loadCircuit?.(pending.circuit));
			}
			this.#check();
			return this.finish(pending, await sign(pending.dataToSign));
		} finally {
			pending.prepared.free?.();
		}
	}

	async call<T>(fn: StatelessExport, args: unknown[]): Promise<T> {
		return callPresenter(await this.#moduleOnce(), fn, args) as T;
	}

	dispose(): void {
		this.#disposed = true;
		this.#provers?.free?.();
		this.#provers = undefined;
		this.#module = undefined;
	}

	#check() {
		if (this.#disposed) throw new Error('The ZKP host was disposed of');
	}

	async #moduleOnce(): Promise<ZkpPresenterModule> {
		this.#check();
		const module = this.#module ?? await (this.#options.loadModule ?? loadPresenterModule)(this.#options.moduleUrl);
		this.#check();
		this.#module = module;
		return module;
	}
}
