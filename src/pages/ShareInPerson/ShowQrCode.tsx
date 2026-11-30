import CredentialsContext from '@/context/CredentialsContext';
import React, { useContext } from 'react';
import { QRCode } from 'react-qr-code';

const ShowQrCode = () => {
	const [text, setText] = React.useState<string | null>(null);
	const [qrcode, setQrcode] = React.useState<string | null>(null);
	const { vcEntityList } = useContext(CredentialsContext)

	React.useEffect(() => {
		void (async () => {
			window.nativeWrapper.onProximityRequest?.('step', (payload) => {setText((prev) => prev + '\nStep: ' + JSON.stringify(payload, null, 2))});
			window.nativeWrapper.onProximityRequest?.('credentials', (payload) => {
				setText((prev) => prev + '\nCredentials:' + JSON.stringify(payload, null, 2))
				return vcEntityList.map((vc) => ({id: vc.credentialId, raw: vc.data, batch_id: vc.batchId, instance_id: vc.instanceId, format: vc.format}));
			});
			window.nativeWrapper.onProximityRequest?.('sign', (payload) => {setText((prev) => prev + '\nSign:' + JSON.stringify(payload, null, 2))});
			window.nativeWrapper.onProximityRequest?.('consent', (payload) => {setText((prev) => prev + '\nConsent:' + JSON.stringify(payload, null, 2))});
			window.nativeWrapper.onProximityRequest?.('readerTrust', (payload) => {setText((prev) => prev + '\nReaderTrust:' + JSON.stringify(payload, null, 2))});
			window.nativeWrapper.onProximityRequest?.('complete', (payload) => {setText((prev) => prev + '\nComplete:' + JSON.stringify(payload, null, 2))});
			const startResult = await window.nativeWrapper.proximityStart?.({ mode: 'central' });
			setText(JSON.stringify(startResult, null, 2));
			setQrcode(startResult?.mdocUri ?? null);
		})();
	}, []);

	return (
		<div>
			<h1>
				QR Code
			</h1>
			{qrcode && <QRCode value={qrcode} />}
		<pre>
			{text}
		</pre>
		</div>
	);
};

export default ShowQrCode;
