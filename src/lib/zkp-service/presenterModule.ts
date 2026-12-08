/**
 * The presenter wasm, as this wallet calls it.
 *
 * The module is not an npm dependency: it is built from
 * `siros-wallet-core/proving/siros-zkp-req-wasm` with `wasm-pack build
 * --target web` and served beside the app, the same way the realeyes
 * demonstrator and the mini-wallet load it. So it arrives at runtime, from a
 * configured URL, and this file is the only place that knows its shape.
 *
 * Declaring the surface rather than importing types has one more use: a test
 * substitutes a plain object for the module, and the service under test never
 * needs a wasm runtime.
 */

/** The proof a prover produced. */
export interface ProofOutput {
	pseudonym(): Uint8Array;
	zkProof(): Uint8Array;
}

/** A prepared proof job; opaque, and only the prover reads it. */
export interface ProofJob {
	readonly __brand?: 'ProofJob';
}

/** The presenter's prepared state, held between the chain's steps. */
export interface PreparedPresenter {
	dataToSign(): Uint8Array;
	job(deviceSignature: Uint8Array): ProofJob;
	assemble(output: ProofOutput): Uint8Array;
}

/** The provers of whatever artifacts were loaded. */
export interface Provers {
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
	reviewZkpReqRequest(query: unknown, clientMetadata: unknown): unknown;
	seedCommits(credential: string, seed: Uint8Array): { commits: boolean } | null;
	credentialUsable(credential: string): { usable: boolean; code: string } | null;
	vpTokenJson(entries: unknown): string;
}

/** How the module is fetched. Replaceable, so tests need no network. */
export type ModuleLoader = (url: string) => Promise<ZkpPresenterModule>;

const importModule: ModuleLoader = (url) =>
	/* @vite-ignore */ import(url) as Promise<ZkpPresenterModule>;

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
