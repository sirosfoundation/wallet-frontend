import { describe, expect, it, vi } from 'vitest';
import { ZkpInPageHost } from './hosts/ZkpInPageHost';
import { createArtifactFetcher } from './resources';
import { ZkpService } from './ZkpService';
import type { ZkpPresenterModule } from './presenterModule';
import type { ZkpPresentationRequest } from './types';

vi.mock('@/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const SEED = new Uint8Array(16).fill(7);
const DATA_TO_SIGN = new Uint8Array([1, 2, 3]);
const SIGNATURE = new Uint8Array(64).fill(9);
const PRESENTATION = new Uint8Array([4, 5, 6]);
const PSEUDONYM = new Uint8Array(32).fill(3);

const request: ZkpPresentationRequest = {
	system: 'urn:circuits:longfellow:nym_auth:v1',
	query: { id: 'nym', format: 'zkp_req' },
	clientMetadata: { vp_formats_supported: { zkp_req: {} } },
	credential: 'the-mdoc',
	seed: SEED,
	handover: new Uint8Array([8]),
	verifierIdForm: 'x509_san_dns',
	verifierId: 'x509_san_dns:verifier.example',
};

/**
 * A stand-in for the wasm module: the same surface, and a log of the order it
 * was called in, which is the part worth asserting.
 */
type SpyModule = ZkpPresenterModule & { lastPrepareInput?: unknown };

function fakeModule(overrides: Partial<ZkpPresenterModule> = {}) {
	const calls: string[] = [];
	const output = {
		pseudonym: () => PSEUDONYM,
		zkProof: () => new Uint8Array([7]),
	};
	const module: SpyModule = {
		ZkpPresenter: {
			prepare: vi.fn((input: unknown) => {
				calls.push('prepare');
				module.lastPrepareInput = input;
				return {
					dataToSign: () => {
						calls.push('dataToSign');
						return DATA_TO_SIGN;
					},
					job: (signature: Uint8Array) => {
						calls.push(`job(${signature.length})`);
						return {};
					},
					assemble: () => {
						calls.push('assemble');
						return PRESENTATION;
					},
				};
			}),
		},
		ZkpProvers: class {
			#loaded: string[] = [];
			loadLongfellow(bytes: Uint8Array) {
				calls.push(`loadLongfellow(${bytes.length})`);
				this.#loaded.push('longfellow');
			}
			loadVega(bytes: Uint8Array) {
				calls.push(`loadVega(${bytes.length})`);
				this.#loaded.push('vega');
			}
			systems() {
				return this.#loaded;
			}
			prove() {
				calls.push('prove');
				return output;
			}
		} as never,
		reviewZkpReqRequest: vi.fn(() => ({ valid: { options: [[0]], req_sets: false } })),
		seedCommits: vi.fn(() => ({ commits: true })),
		credentialUsable: vi.fn(() => ({ usable: true, code: '' })),
		vpTokenJson: vi.fn(() => '{"nym":[]}'),
		...overrides,
	} as SpyModule;

	return { module, calls };
}

function inPageHost(module: ZkpPresenterModule, artifacts = { longfellow: new Uint8Array(10) }) {
	return new ZkpInPageHost({
		moduleUrl: 'https://example.test/zkp.js',
		loadModule: async () => module,
		fetchArtifacts: async () => artifacts,
	});
}

describe('ZkpInPageHost', () => {
	it('loads the artifacts and names the systems that can prove', async () => {
		const { module, calls } = fakeModule();
		const host = inPageHost(module);

		expect(await host.load({ longfellowUrl: 'https://example.test/c.zst' })).toEqual([
			'longfellow',
		]);
		expect(calls).toEqual(['loadLongfellow(10)']);
	});

	// The device key stays with its owner: the chain stops, the signature comes
	// in, and the chain carries on.
	it('runs the presenter chain in order, asking for a signature in the middle', async () => {
		const { module, calls } = fakeModule();
		const host = inPageHost(module);
		await host.load({ longfellowUrl: 'https://example.test/c.zst' });
		const sign = vi.fn(async (data: Uint8Array) => {
			expect(data).toEqual(DATA_TO_SIGN);
			calls.push('sign');
			return SIGNATURE;
		});

		const result = await host.present(request, sign);

		expect(calls).toEqual([
			'loadLongfellow(10)',
			'prepare',
			'dataToSign',
			'sign',
			`job(${SIGNATURE.length})`,
			'prove',
			'assemble',
		]);
		expect(result).toEqual({ presentation: PRESENTATION, pseudonym: PSEUDONYM });
	});

	// The presenter wants its JSON as text; a caller passing objects should not
	// have to know that.
	it('hands the query and the metadata to the presenter as text', async () => {
		const { module } = fakeModule();
		const host = inPageHost(module);
		await host.load({});
		await host.present(request, async () => SIGNATURE);

		expect(module.lastPrepareInput).toMatchObject({
			system: request.system,
			query: JSON.stringify(request.query),
			clientMetadata: JSON.stringify(request.clientMetadata),
			credential: 'the-mdoc',
			seed: SEED,
			verifierIdForm: 'x509_san_dns',
		});
		expect(module.lastPrepareInput).not.toHaveProperty('rulebook');
	});

	it('refuses to present before the artifacts are loaded', async () => {
		const { module } = fakeModule();

		await expect(inPageHost(module).present(request, async () => SIGNATURE)).rejects.toThrow(
			/load the artifacts first/,
		);
	});

	it('answers a query with no pseudonym without one', async () => {
		const { module } = fakeModule();
		(module.ZkpProvers as unknown as { prototype: { prove: () => unknown } }).prototype.prove =
			() => ({ pseudonym: () => undefined, zkProof: () => new Uint8Array([1]) });
		const host = inPageHost(module);
		await host.load({});

		const result = await host.present(request, async () => SIGNATURE);

		expect(result).toEqual({ presentation: PRESENTATION });
	});

	// A deployment serving a presenter older than this wallet. Saying which
	// export is missing is the difference between a one-line fix and an
	// afternoon.
	it('says which export a module does not serve', async () => {
		const { module } = fakeModule();
		delete (module as { reviewZkpReqRequest?: unknown }).reviewZkpReqRequest;

		await expect(inPageHost(module).call('reviewZkpReqRequest', [{}, {}])).rejects.toThrow(
			/serves no reviewZkpReqRequest: it is older than this wallet expects/,
		);
	});

	it('routes the stateless exports to the module', async () => {
		const { module } = fakeModule();
		const host = inPageHost(module);

		expect(await host.call('seedCommits', ['the-mdoc', SEED])).toEqual({ commits: true });
		expect(module.seedCommits).toHaveBeenCalledWith('the-mdoc', SEED);
	});
});

describe('V2 circuit selection', () => {
	const selected = 'item-age';
	const offered = ['fixed', selected];
	const url = 'https://wallet.test/prover/siros_zkp_req_wasm.js';

	function v2() {
		const { module } = fakeModule();
		const prepared = module.ZkpPresenter.prepare({});
		prepared.system = () => selected;
		prepared.free = vi.fn();
		module.ZkpPresenter.prepare = vi.fn(() => prepared);
		const handle = { free: vi.fn() };
		const provers = new module.ZkpProvers();
		provers.add = vi.fn(() => provers.systems().push(selected));
		module.ZkpProvers = class { constructor() { return provers; } } as never;
		module.circuitFile = () => 'item-age.lfa2.zst';
		module.circuitSize = () => 1;
		module.obtainProver = vi.fn(async () => handle);
		module.loadProver = vi.fn(() => handle);
		const options = { moduleUrl: url, loadModule: async () => module, loadSystems: async () => offered };
		return { module, prepared, options };
	}

	it('loads only the Rust-selected circuit on demand, before signing, and reuses it', async () => {
		const { module, options } = v2();
		const host = new ZkpInPageHost(options);
		expect(await host.load({})).toEqual(offered);
		expect(module.obtainProver).not.toHaveBeenCalled();
		const sign = async () => {
			expect(module.obtainProver).toHaveBeenCalledWith({ system: selected, mirrors: ['https://wallet.test/prover/circuits/'] });
			return SIGNATURE;
		};
		await host.present({ ...request, system: undefined }, sign);
		await host.present({ ...request, system: undefined }, sign);
		expect(module.ZkpPresenter.prepare).toHaveBeenCalledWith(expect.not.objectContaining({ system: expect.anything() }));
		expect(module.obtainProver).toHaveBeenCalledTimes(1);
	});

	it('rejects invalid external bytes and releases the prepared state before asking for a signature', async () => {
		const { module, prepared, options } = v2();
		const bytes = new Uint8Array([0]);
		const loadCircuit = vi.fn(() => bytes);
		const host = new ZkpInPageHost({ ...options, loadCircuit });
		await host.load({});
		vi.mocked(module.loadProver).mockImplementation(() => { throw new Error('artifact_pin'); });
		const sign = vi.fn();
		await expect(host.present({ ...request, system: undefined }, sign)).rejects.toThrow('artifact_pin');
		expect(loadCircuit).toHaveBeenCalledWith({ system: selected, file: 'item-age.lfa2.zst', size: 1 });
		expect(module.loadProver).toHaveBeenCalledWith(selected, bytes);
		expect(module.obtainProver).not.toHaveBeenCalled();
		expect(prepared.free).toHaveBeenCalledOnce();
		expect(sign).not.toHaveBeenCalled();
	});
});

describe('ZkpService', () => {
	function service(module: ZkpPresenterModule) {
		return new ZkpService({
			host: inPageHost(module),
			artifacts: { longfellowUrl: 'https://example.test/c.zst' },
		});
	}

	it('loads the artifacts once, however often it is asked', async () => {
		const { module, calls } = fakeModule();
		const zkp = service(module);

		await Promise.all([zkp.systems(), zkp.systems()]);
		await zkp.systems();

		expect(calls.filter((call) => call.startsWith('loadLongfellow'))).toHaveLength(1);
	});

	// A first failure must not be permanent: the artifact may still have been
	// deploying, or the device offline for a moment.
	it('tries again after a failed load', async () => {
		const { module } = fakeModule();
		let attempt = 0;
		const host = new ZkpInPageHost({
			moduleUrl: 'https://example.test/zkp.js',
			loadModule: async () => module,
			fetchArtifacts: async () => {
				attempt += 1;
				if (attempt === 1) throw new Error('offline');
				return { longfellow: new Uint8Array(10) };
			},
		});
		const zkp = new ZkpService({ host, artifacts: { longfellowUrl: 'https://x.test/c' } });

		await expect(zkp.systems()).rejects.toThrow('offline');
		expect(await zkp.systems()).toEqual(['longfellow']);
	});

	it('reviews a request through the same module that proves it', async () => {
		const { module } = fakeModule();

		const verdict = await service(module).review(request.query, request.clientMetadata);

		expect(verdict).toEqual({ valid: { options: [[0]], req_sets: false } });
		expect(module.reviewZkpReqRequest).toHaveBeenCalledWith(
			request.query,
			request.clientMetadata,
		);
	});

	it('asks the module whether a delivered seed commits', async () => {
		const { module } = fakeModule();

		expect(await service(module).seedCommits('the-mdoc', SEED)).toEqual({ commits: true });
	});

	it('loads the artifacts before it presents', async () => {
		const { module, calls } = fakeModule();

		await service(module).present(request, async () => SIGNATURE);

		expect(calls[0]).toBe('loadLongfellow(10)');
	});
});

describe('createArtifactFetcher', () => {
	function response(bytes: Uint8Array, ok = true, status = 200) {
		return {
			ok,
			status,
			arrayBuffer: async () => bytes.buffer.slice(0) as ArrayBuffer,
		} as Response;
	}

	it('fetches each artifact once and keeps the bytes', async () => {
		const fetchImpl = vi.fn(async () => response(new Uint8Array([1, 2])));
		const fetcher = createArtifactFetcher(fetchImpl as unknown as typeof fetch);

		await fetcher({ longfellowUrl: 'https://x.test/c.zst' });
		const second = await fetcher({ longfellowUrl: 'https://x.test/c.zst' });

		expect(fetchImpl).toHaveBeenCalledTimes(1);
		expect(second.longfellow).toEqual(new Uint8Array([1, 2]));
	});

	it('fetches both artifacts when both are named', async () => {
		const fetchImpl = vi.fn(async () => response(new Uint8Array([1])));
		const fetcher = createArtifactFetcher(fetchImpl as unknown as typeof fetch);

		const artifacts = await fetcher({
			longfellowUrl: 'https://x.test/c.zst',
			vegaUrl: 'https://x.test/s.zst',
		});

		expect(fetchImpl).toHaveBeenCalledTimes(2);
		expect(artifacts.longfellow).toBeDefined();
		expect(artifacts.vega).toBeDefined();
	});

	it('has nothing to fetch when no artifact is named', async () => {
		const fetchImpl = vi.fn();
		const fetcher = createArtifactFetcher(fetchImpl as unknown as typeof fetch);

		expect(await fetcher({})).toEqual({});
		expect(fetchImpl).not.toHaveBeenCalled();
	});

	it('says which artifact answered what', async () => {
		const fetchImpl = vi.fn(async () => response(new Uint8Array(), false, 404));
		const fetcher = createArtifactFetcher(fetchImpl as unknown as typeof fetch);

		await expect(fetcher({ longfellowUrl: 'https://x.test/c.zst' })).rejects.toThrow(
			/https:\/\/x.test\/c.zst answered 404/,
		);
	});

	it('does not remember a failure', async () => {
		let attempt = 0;
		const fetchImpl = vi.fn(async () => {
			attempt += 1;
			if (attempt === 1) throw new Error('offline');
			return response(new Uint8Array([5]));
		});
		const fetcher = createArtifactFetcher(fetchImpl as unknown as typeof fetch);

		await expect(fetcher({ longfellowUrl: 'https://x.test/c.zst' })).rejects.toThrow('offline');
		expect((await fetcher({ longfellowUrl: 'https://x.test/c.zst' })).longfellow).toEqual(
			new Uint8Array([5]),
		);
	});
});
