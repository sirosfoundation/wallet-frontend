/** Runtime interface of the wallet-core wasm-bindgen presenter. */
import type { StatelessExport } from './workerProtocol';

interface WasmHandle {
	free?(): void;
}

/** The proof a prover produced. */
export interface ProofOutput extends WasmHandle {
	pseudonym(): Uint8Array | undefined;
	zkProof(): Uint8Array;
}

/** A prepared proof job; opaque, and only the prover reads it. */
export interface ProofJob extends WasmHandle {
	readonly __brand?: 'ProofJob';
}

/** The presenter's prepared state, held between the chain's steps. */
export interface PreparedPresenter extends WasmHandle {
	system?(): string;
	dataToSign(): Uint8Array;
	job(deviceSignature: Uint8Array): ProofJob;
	assemble(output: ProofOutput): Uint8Array;
}

/** The provers of whatever artifacts were loaded. */
export interface Provers extends WasmHandle {
	add(prover: WasmHandle): void;
	loadLongfellow(circuitsZst: Uint8Array): void;
	loadVega(shapesZst: Uint8Array): void;
	systems(): string[];
	prove(job: ProofJob): ProofOutput;
}

/**
 * The module's exports this wallet uses. `reviewZkpReqRequest` is here because
 * the same module answers both halves: what the request asks for, and the proof
 * that answers it. Keeping them together is the point — there is one
 * implementation of the protocol, and it is this one.
 */
export interface ZkpPresenterModule {
	default?: (input?: unknown) => Promise<unknown>;
	ZkpPresenter: { prepare(input: unknown): PreparedPresenter };
	ZkpProvers: new () => Provers;
	circuitFile(id: string): string;
	circuitSize(id: string): number;
	loadProver(id: string, bytes: Uint8Array): WasmHandle;
	obtainProver(input: { system: string; mirrors: string[] }): Promise<WasmHandle>;
	reviewZkpReqRequest(query: unknown, clientMetadata: unknown): unknown;
	seedCommits(credential: string, seed: Uint8Array): { commits: boolean } | null;
	credentialUsable(credential: string): { usable: boolean; code: string } | null;
	vpTokenJson(entries: unknown): string;
}

/** How the module is fetched. Replaceable, so tests need no network. */
export type ModuleLoader = (url: string) => Promise<ZkpPresenterModule>;

const importModule: ModuleLoader = (url) =>
	import(/* @vite-ignore */ url) as Promise<ZkpPresenterModule>;

/**
 * Loads and initialises the module at `url`, once per URL.
 *
 * `wasm-pack --target web` emits an ES module whose default export fetches and
 * instantiates the `.wasm` beside it; calling it is what makes the exports
 * usable, and calling it twice is wasteful rather than wrong — hence the cache.
 */
export function createPresenterModuleLoader(load: ModuleLoader = importModule) {
	const cache = new Map<string, Promise<ZkpPresenterModule>>();

	return function loadPresenterModule(url: string): Promise<ZkpPresenterModule> {
		const pending = cache.get(url);
		if (pending) return pending;

		const started = (async () => {
			const module = await load(url);
			if (typeof module.default === 'function') await module.default();
			return module;
		})().catch((error) => {
			// A failed load must not poison the URL: the next attempt may be
			// after the artifact finished deploying, or after the user came back
			// online.
			cache.delete(url);
			throw error;
		});

		cache.set(url, started);
		return started;
	};
}

/** The shared loader, which is all the app needs. */
export const loadPresenterModule = createPresenterModuleLoader();

export async function loadSystems(moduleUrl: string): Promise<string[]> {
	const url = new URL('systems.js', moduleUrl);
	const { proofSystems } = await import(/* @vite-ignore */ url.href);
	if (!Array.isArray(proofSystems) || !proofSystems.every(id => typeof id === 'string')) {
		throw new Error('Invalid proof system catalogue');
	}
	return proofSystems;
}

// The same allowlist applies in the worker and the page.
export function callPresenter(module: ZkpPresenterModule, fn: StatelessExport, args: unknown[]) {
	if (typeof module[fn] !== 'function') {
		throw new Error(`the presenter module serves no ${fn}: it is older than this wallet expects`);
	}
	switch (fn) {
		case 'reviewZkpReqRequest': return module.reviewZkpReqRequest(args[0], args[1]);
		case 'seedCommits': return module.seedCommits(args[0] as string, args[1] as Uint8Array);
		case 'credentialUsable': return module.credentialUsable(args[0] as string);
		case 'vpTokenJson': return module.vpTokenJson(args[0]);
		default: throw new Error('Unknown presenter operation');
	}
}
