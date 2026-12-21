import { describe, expect, it, vi } from 'vitest';
import { ZkpWorkerHost } from './ZkpWorkerHost';
import type { ZkpWorkerMessage } from '../workerProtocol';
import type { ZkpPresentationRequest } from '../types';

const SIGNATURE = new Uint8Array(64).fill(9);
const DATA_TO_SIGN = new Uint8Array([1, 2, 3]);
const PRESENTATION = new Uint8Array([4, 5, 6]);

const request: ZkpPresentationRequest = {
	system: 'urn:circuits:longfellow:nym_auth:v1',
	query: {},
	clientMetadata: {},
	credential: 'the-mdoc',
	seed: new Uint8Array(16),
	handover: new Uint8Array([8]),
	verifierIdForm: 'semantic',
	verifierId: 'verifier.example',
};

/**
 * A worker that answers the protocol, and records what it was asked. Nothing
 * here instantiates wasm: the host's job is the correlation and the order, and
 * that is what these cases pin.
 */
function fakeWorker(answer?: (message: ZkpWorkerMessage) => unknown) {
	const seen: ZkpWorkerMessage[] = [];
	const worker = {
		onmessage: null as ((event: MessageEvent) => void) | null,
		onerror: null as ((event: { message?: string }) => void) | null,
		terminate: vi.fn(),
		postMessage(message: ZkpWorkerMessage) {
			seen.push(message);
			const reply = answer ? answer(message) : defaultAnswer(message);
			if (reply === undefined) return; // the silent worker: nothing comes back
			queueMicrotask(() =>
				this.onmessage?.({ data: { id: message.id, result: reply } } as MessageEvent),
			);
		},
	};
	return { worker, seen };
}

function defaultAnswer(message: ZkpWorkerMessage): unknown {
	switch (message.type) {
		case 'load':
			return ['longfellow'];
		case 'systems':
			return ['longfellow'];
		case 'begin':
			return { session: 42, dataToSign: DATA_TO_SIGN };
		case 'cancel':
		case 'supply':
			return true;
		case 'finish':
			return { presentation: PRESENTATION };
		case 'call':
			return { commits: true };
	}
}

function host(worker: { postMessage: unknown }, timeoutMs = 1000) {
	return new ZkpWorkerHost({
		moduleUrl: 'https://example.test/zkp.js',
		createWorker: () => worker as unknown as Worker,
		timeoutMs,
	});
}

describe('ZkpWorkerHost', () => {
	it('loads the artifacts through the worker', async () => {
		const { worker, seen } = fakeWorker();

		expect(await host(worker).load({ longfellowUrl: 'https://x.test/c.zst' })).toEqual([
			'longfellow',
		]);
		expect(seen[0]).toMatchObject({
			type: 'load',
			moduleUrl: 'https://example.test/zkp.js',
			source: { longfellowUrl: 'https://x.test/c.zst' },
		});
	});

	// Two crossings, because the device key never crosses: `begin` answers the
	// bytes to sign, the main thread signs, `finish` carries the signature back.
	it('splits the chain around the signature', async () => {
		const { worker, seen } = fakeWorker();
		const sign = vi.fn(async (data: Uint8Array) => {
			expect(data).toEqual(DATA_TO_SIGN);
			return SIGNATURE;
		});

		const result = await host(worker).present(request, sign);

		expect(seen.map((m) => m.type)).toEqual(['begin', 'finish']);
		expect(seen[1]).toMatchObject({ type: 'finish', session: 42, signature: SIGNATURE });
		expect(sign).toHaveBeenCalledOnce();
		expect(result).toEqual({ presentation: PRESENTATION });
	});

	it('drops the prepared session when the user cancels signing', async () => {
		const { worker, seen } = fakeWorker();
		const subject = host(worker);
		await expect(subject.present(request, async () => { throw new Error('cancelled'); })).rejects.toThrow('cancelled');
		expect(seen.map(m => m.type)).toEqual(['begin', 'cancel']);
		expect(seen[1]).toMatchObject({ session: 42 });
	});

	it('does not resume a signing step after the account closes', async () => {
		const { worker, seen } = fakeWorker();
		const subject = host(worker);
		await expect(subject.present(request, async () => {
			subject.dispose();
			return SIGNATURE;
		})).rejects.toThrow('disposed');
		expect(seen.map(m => m.type)).toEqual(['begin']);
	});

	it('checks caller-supplied bytes in the worker before sending the signing request', async () => {
		const circuit = { system: 'age', file: 'age.lfa2.zst', size: 1 };
		const { worker, seen } = fakeWorker(message => message.type === 'begin'
			? { session: 42, dataToSign: DATA_TO_SIGN, circuit }
			: defaultAnswer(message));
		const bytes = new Uint8Array([7]);
		const loadCircuit = vi.fn(() => bytes);
		const subject = new ZkpWorkerHost({ moduleUrl: '/zkp.js', createWorker: () => worker as unknown as Worker, loadCircuit });
		await subject.present(request, async () => {
			expect(loadCircuit).toHaveBeenCalledWith(circuit);
			expect(seen[1]).toMatchObject({ type: 'supply', session: 42, bytes });
			return SIGNATURE;
		});
		expect(seen.map(m => m.type)).toEqual(['begin', 'supply', 'finish']);
	});

	it('keeps a pseudonym when the proof produced one', async () => {
		const pseudonym = new Uint8Array(32).fill(3);
		const { worker } = fakeWorker((message) =>
			message.type === 'finish'
				? { presentation: PRESENTATION, pseudonym }
				: defaultAnswer(message),
		);

		expect(await host(worker).present(request, async () => SIGNATURE)).toEqual({
			presentation: PRESENTATION,
			pseudonym,
		});
	});

	it('answers each request with its own reply', async () => {
		const { worker } = fakeWorker((message) =>
			message.type === 'call' ? { echoed: (message as { args: unknown[] }).args[0] } : undefined,
		);
		const subject = host(worker);

		const [first, second] = await Promise.all([
			subject.call('seedCommits', ['one']),
			subject.call('seedCommits', ['two']),
		]);

		expect(first).toEqual({ echoed: 'one' });
		expect(second).toEqual({ echoed: 'two' });
	});

	it('refuses the step the worker never answered', async () => {
		const { worker } = fakeWorker(() => undefined);

		await expect(host(worker, 20).load({})).rejects.toThrow(/did not answer load in time/);
	});

	it('carries the worker refusal through', async () => {
		const { worker } = fakeWorker();
		worker.postMessage = function (message: ZkpWorkerMessage) {
			queueMicrotask(() =>
				this.onmessage?.({
					data: { id: message.id, error: 'access_denied' },
				} as MessageEvent),
			);
		};

		await expect(host(worker).load({})).rejects.toThrow('access_denied');
	});

	// A dead worker takes everything in flight with it; leaving the promises
	// pending would hang a presentation instead of refusing it.
	it('fails what is in flight when the worker dies', async () => {
		const { worker } = fakeWorker(() => undefined);
		const subject = host(worker);
		const pending = subject.load({});

		worker.onerror?.({ message: 'worker exploded' });

		await expect(pending).rejects.toThrow('worker exploded');
	});

	it('fails what is in flight when it is disposed of, and terminates the worker', async () => {
		const { worker } = fakeWorker(() => undefined);
		const subject = host(worker);
		const pending = subject.load({});

		subject.dispose();

		await expect(pending).rejects.toThrow(/disposed of/);
		expect(worker.terminate).toHaveBeenCalledOnce();
	});

	it('has no systems before a worker exists', async () => {
		const { worker, seen } = fakeWorker();

		expect(await host(worker).systems()).toEqual([]);
		expect(seen).toEqual([]);
	});
});
