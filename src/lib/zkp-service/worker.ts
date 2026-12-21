import { isZkpRefusal } from './types';
import type { PreparedPresentation } from './chain';
import { ZkpInPageHost } from './hosts/ZkpInPageHost';
import type { ZkpWorkerMessage, ZkpWorkerResponse } from './workerProtocol';

let host: ZkpInPageHost;
let nextSession = 1;
const sessions = new Map<number, PreparedPresentation>();

async function handle(message: ZkpWorkerMessage): Promise<unknown> {
	if ('moduleUrl' in message) host ??= new ZkpInPageHost({ moduleUrl: message.moduleUrl });
	switch (message.type) {
		case 'load': return host.load(message.source);
		case 'call': return host.call(message.fn, message.args);
		case 'systems': return host?.systems() ?? [];
		case 'begin': {
			const pending = host.begin(message.request);
			try {
				if (!message.external) await host.supply(pending);
				const session = nextSession++;
				sessions.set(session, pending);
				return { session, dataToSign: pending.dataToSign, circuit: pending.circuit };
			} catch (error) {
				pending.prepared.free?.();
				throw error;
			}
		}
		case 'supply':
		case 'cancel':
		case 'finish': {
			const pending = sessions.get(message.session);
			if (!pending) throw new Error('no such ZKP session');
			if (message.type === 'supply') return host.supply(pending, message.bytes);
			sessions.delete(message.session);
			try {
				if (message.type === 'finish') return host.finish(pending, message.signature);
				return true;
			} finally {
				pending.prepared.free?.();
			}
		}
	}
}

globalThis.onmessage = async ({ data }: MessageEvent<ZkpWorkerMessage>) => {
	let response: ZkpWorkerResponse;
	try {
		response = { id: data.id, result: await handle(data) };
	} catch (error) {
		const reason = isZkpRefusal(error)
			? { error_code: error.error_code, kind: error.kind, code: error.code }
			: error instanceof Error ? error.message : 'ZKP operation failed';
		response = { id: data.id, error: reason };
	}
	globalThis.postMessage(response);
};
