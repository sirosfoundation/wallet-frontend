import React from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { useOIDFlowSignHandler } from '@/hooks/useOIDFlowSignHandler';
import { ZkpServiceContext } from '@/context/ZkpServiceContext';
import { WscdManagerClientContext } from '@/context/WscdManagerClientContext';
import { createZkpHost, ZkpService } from '@/lib/zkp-service';
import ZkpWorker from '@/lib/zkp-service/worker?worker';
import { acceptAuxiliaryData } from '@/lib/verifiable-credentials';
import { zkpSelectionFor } from '@/lib/openid-flow/utils/zkp-req-facts';

const host = createZkpHost({
	moduleUrl: '/wallet-prover/siros_zkp_req_wasm.js',
	createWorker: () => new ZkpWorker(),
});
const service = new ZkpService({ host, artifacts: {} });
const device = {
	async signZkpStatement({ kid, dataToSign }) {
		return new Uint8Array(await window.signFixture(kid, [...dataToSign]));
	},
};
function Fixture() {
	const { signPresentation } = useOIDFlowSignHandler();
	window.present = async ({ query, metadata, credential, auxiliary, clientId, nonce, origin, responseURI, thumbprint }) => {
		const receipt = await acceptAuxiliaryData(auxiliary, credential, (data, seed) => service.seedCommits(data, seed));
		if (receipt.unchecked || receipt.refusals.length) throw new Error('Rejected fixture opening');
		if (!(await service.review(query, metadata))?.valid) throw new Error('Rejected query');
		const selected = zkpSelectionFor({
			dcqlQuery: { credentials: [query] }, descriptorId: query.id,
			metadata: receipt.entries, clientMetadata: metadata, clientId,
		});
		const result = await signPresentation({
			nonce, origin, responseUri: responseURI, audience: origin ? 'origin:' + origin : clientId,
			verifierJwkThumbprint: thumbprint,
			credentialsToInclude: [{ credentialId: 'test', credentialQueryId: query.id, credentialRaw: credential, ...selected }],
		});
		return JSON.parse(result.vpToken);
	};
	return null;
}

const root = createRoot(document.body);
flushSync(() => root.render(
	<ZkpServiceContext.Provider value={{ zkpService: service }}>
		<WscdManagerClientContext.Provider value={{ wscdManagerClient: device }}>
			<Fixture />
		</WscdManagerClientContext.Provider>
	</ZkpServiceContext.Provider>,
));
