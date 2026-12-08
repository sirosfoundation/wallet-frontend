/**
 * The ZKP worker: the presenter off the main thread.
 *
 * Everything expensive happens here — instantiating the module, holding the
 * circuit artifacts, proving — so the UI keeps painting while a proof runs.
 * The worker owns one module and one set of provers for its lifetime; the host
 * disposes of the whole worker rather than resetting it.
 */

import { completePresentation, preparePresentation, type PreparedPresentation } from './chain';
import { loadPresenterModule, type Provers, type ZkpPresenterModule } from './presenterModule';
import { createArtifactFetcher } from './resources';
import type { ZkpWorkerMessage, ZkpWorkerResponse } from './workerProtocol';

const fetchArtifacts = createArtifactFetcher();

let module: ZkpPresenterModule | undefined;
let provers: Provers | undefined;
let nextSession = 1;
const sessions = new Map<number, PreparedPresentation>();

async function moduleOnce(url: string): Promise<ZkpPresenterModule> {
	module ??= await loadPresenterModule(url);
	return module;
}

async function handle(message: ZkpWorkerMessage): Promise<unknown> {
	switch (message.type) {
		case 'load': {
			const loaded = await moduleOnce(message.moduleUrl);
			provers ??= new loaded.ZkpProvers();
			const artifacts = await fetchArtifacts(message.source);
			if (artifacts.longfellow) provers.loadLongfellow(artifacts.longfellow);
			if (artifacts.vega) provers.loadVega(artifacts.vega);
			return provers.systems();
		}

		case 'call': {
			const loaded = await moduleOnce(message.moduleUrl);
			// The exports that read their inputs and answer: no artifacts, no
			// prepared state. They run here so the module is instantiated once
			// per wallet rather than once per thread that asks a question.
			const fn = loaded[message.fn];
			if (typeof fn !== 'function') {
				throw new Error(
					`the presenter module serves no ${message.fn}: it is older than this wallet expects`,
				);
			}
			return (fn as (...args: unknown[]) => unknown)(...message.args);
		}

		case 'systems':
			return provers?.systems() ?? [];

		case 'begin': {
			const loaded = await moduleOnce(message.moduleUrl);
			const prepared = preparePresentation(loaded, message.request);
			const session = nextSession++;
			sessions.set(session, prepared);
			return { session, dataToSign: prepared.dataToSign };
		}

		case 'finish': {
			const prepared = sessions.get(message.session);
			// The session is dropped before the proof runs: it is single-use
			// either way, and a failure must not leave the seed in memory.
			sessions.delete(message.session);
			if (!prepared) throw new Error('no such ZKP session');
			if (!provers) throw new Error('the worker has no provers: load the artifacts first');
			return completePresentation(provers, prepared, message.signature);
		}
	}
}

globalThis.onmessage = async ({ data }: MessageEvent<ZkpWorkerMessage>) => {
	const answer = async (): Promise<ZkpWorkerResponse> => {
		try {
			return { id: data.id, result: await handle(data) };
		} catch (error) {
			// The presenter's refusals are objects, not Errors; keep whichever
			// text the host can show, and let it decide what to do with it.
			return {
				id: data.id,
				error:
					error instanceof Error
						? error.message
						: typeof error === 'string'
							? error
							: JSON.stringify(error),
			};
		}
	};

	globalThis.postMessage(await answer());
};
