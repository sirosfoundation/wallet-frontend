import init, {
	TrustedPasskeyChain,
} from '@sirosfoundation/wallet-private-data';
import { WorkerMessage } from './types';

let chain: TrustedPasskeyChain | null = null;

const ready = (async () => {
	await init();

	return Promise.resolve();
})();

globalThis.onmessage = async ({ data }: MessageEvent<WorkerMessage>) => {
	await ready;

	try {
		let result: unknown;

		switch (data.action) {
			case 'ping': {
				result = true;
				break;
			}
			case 'create': {
				if (chain instanceof TrustedPasskeyChain)
					throw new Error('Chain already exists');

				const { credentialId, prfInput, prfOutput } = data;

				chain = await TrustedPasskeyChain.create(
					credentialId,
					prfInput,
					prfOutput,
				);

				result = {
					headHash: chain.headHash(),
					trustedPasskeys: chain
						.trustedPasskeys()
						.map((tp) => ({
							credentialId: tp.credentialId,
							ecdhPublicKey: tp.ecdhPublicKey,
						})),
				};
				break;
			}
			case 'load': {
				if (chain instanceof TrustedPasskeyChain)
					throw new Error('Chain already exists');

				const { steps, credentialId, prfOutput, remembered } = data;

				chain = await TrustedPasskeyChain.load(
					steps,
					credentialId,
					prfOutput,
					remembered,
				);

				result = {
					headHash: chain.headHash(),
					trustedPasskeys: chain
						.trustedPasskeys()
						.map((tp) => ({
							credentialId: tp.credentialId,
							ecdhPublicKey: tp.ecdhPublicKey,
						})),
				};
				break;
			}
			case 'steps': {
				result = chain.steps();
				break;
			}
			case 'status': {
				result = {
					headHash: chain.headHash(),
					trustedPasskeys: chain
						.trustedPasskeys()
						.map((tp) => ({
							credentialId: tp.credentialId,
							ecdhPublicKey: tp.ecdhPublicKey,
						})),
					rejectedSteps: chain.rejectedSteps(),
					rejectedReason: chain.rejectedReason(),
				};
				break;
			}
			case 'reset': {
				chain?.free();
				chain = null;
				break;
			}
		}

		globalThis.postMessage({ id: data.id, result });
	} catch (err) {
		globalThis.postMessage({
			id: data.id,
			error: err instanceof Error ? err.message : String(err),
		});
	}
};
