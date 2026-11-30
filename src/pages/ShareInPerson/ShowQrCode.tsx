import React from 'react';

const ShowQrCode = () => {
	const [text, setText] = React.useState<string | null>(null);

	React.useEffect(() => {
		void (async () => {
			window.nativeWrapper.onProximityRequest?.('step', (payload) => {setText((prev) => prev + '\n' + JSON.stringify(payload, null, 2))});
			window.nativeWrapper.onProximityRequest?.('credentials', (payload) => {setText((prev) => prev + '\n' + JSON.stringify(payload, null, 2))});
			window.nativeWrapper.onProximityRequest?.('sign', (payload) => {setText((prev) => prev + '\n' + JSON.stringify(payload, null, 2))});
			window.nativeWrapper.onProximityRequest?.('consent', (payload) => {setText((prev) => prev + '\n' + JSON.stringify(payload, null, 2))});
			window.nativeWrapper.onProximityRequest?.('readerTrust', (payload) => {setText((prev) => prev + '\n' + JSON.stringify(payload, null, 2))});
			window.nativeWrapper.onProximityRequest?.('complete', (payload) => {setText((prev) => prev + '\n' + JSON.stringify(payload, null, 2))});
			const startResult = await window.nativeWrapper.proximityStart?.({ mode: 'central' });
			setText(JSON.stringify(startResult, null, 2));
		})();
	}, []);

	return (
		<pre>
			{text}
		</pre>
	);
};

export default ShowQrCode;
