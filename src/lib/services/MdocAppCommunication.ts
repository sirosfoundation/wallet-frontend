import { DataItem, parse } from '@auth0/mdl';
import { cborDecode, cborEncode } from '@auth0/mdl/lib/cbor';
import { AuthZENClient } from '@sirosfoundation/authzen-client';
import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { VerifiableCredentialFormat } from 'wallet-common';
import { BACKEND_URL } from '@/config';
import type { ExtendedVcEntity } from '@/context/CredentialsContext';
import SessionContext from '@/context/SessionContext';
import { useHttpClient } from '@/hooks/useHttpClient';
import { DEFAULT_TENANT_ID, getTenantFromUrlPath } from '@/lib/tenant';
import { fromBase64, fromBase64Url, toBase64 } from '@/lib/utils';
import { getCredentialType } from '@/lib/utils/getCredentialType';
import { extractIssuerSignedB64 } from '@/lib/verifiable-credentials/formats/mdoc';
import { getLeastUsedCredentialInstance } from '@/lib/verifiable-credentials/instances';
import { presentableCopies } from '@/lib/wallet-core/WalletCore';
import { WalletStateUtils } from '@/services/WalletStateUtils';

type Sharing =
	| { status: 'starting' | 'sending' | 'success' | 'failed' | 'unavailable' | 'historyFailed' }
	| { status: 'qr'; qr: string }
	| { status: 'consent'; claims: string[]; trusted: boolean; approve(): void };

// The native SDK owns engagement, reader authentication, BLE and delivery.
// A session is scoped to the one card opened by the user and one approval.
export function useMdocAppCommunication(card: ExtendedVcEntity | null) {
	const session = useContext(SessionContext);
	const httpClient = useHttpClient();
	const epoch = session.keystore.getWalletSession();
	const latest = useRef({ session, card });
	latest.current = { session, card };
	const [state, setState] = useState<Sharing | null>(null);
	const stop = useRef<() => void>(undefined);
	const close = useCallback(() => {
		stop.current?.();
		setState(null);
	}, []);
	useEffect(() => close, [close, epoch, card?.batchId]);

	const bridge = window.top === window ? window.nativeWrapper : undefined;
	function selected() {
		const { session: { keystore }, card: current } = latest.current;
		const wallet = keystore.getCalculatedWalletState();
		if (!wallet || !current || epoch == null || epoch !== keystore.getWalletSession() ||
			current.format !== VerifiableCredentialFormat.MSO_MDOC || current.isExpired ||
			!wallet.credentials.some(c => c.credentialId === current.credentialId && c.data === current.data)) return;
		const copy = getLeastUsedCredentialInstance(current.batchId, [current], wallet);
		if (copy && presentableCopies(wallet, [current]).includes(copy)) return copy;
	}

	async function start() {
		const copy = selected();
		if (!copy || stop.current) return;
		const { credentialId: id, batchId, format, data } = copy;
		const docType = getCredentialType(card.parsedCredential);
		const on: typeof bridge.onProximityRequest = bridge.onProximityRequest.bind(bridge);
		let deny: (() => void) | undefined;
		let approved: string[] | undefined;
		let signing: 'pending' | 'signed' | undefined;
		function active() {
			if (stop.current !== end) return false;
			const current = selected();
			return current?.credentialId === id && current.data === data && current.kid === copy.kid;
		}
		const timer = setTimeout(() => end('failed'), 120_000);
		function end(status?: 'failed' | 'unavailable') {
			if (stop.current !== end) return;
			stop.current = undefined;
			clearTimeout(timer);
			deny?.();
			remove.forEach(off => off());
			void bridge.proximityStop({}).catch(() => {});
			if (status) setState({ status });
		}

		const remove = [
			// A one-copy native family needs a representative at index zero.
			on('credentials', () => active() ? [{ id, format, raw: data, batch_id: batchId, instance_id: 0 }] : []),
			on('readerTrust', async ({ x5chain }) => {
				if (!active()) return { trusted: false };
				const hash = await crypto.subtle.digest('SHA-256', Uint8Array.from(fromBase64(x5chain[0])));
				const id = Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
				const client = new AuthZENClient({
					httpClient, tenantId: getTenantFromUrlPath() ?? DEFAULT_TENANT_ID, baseUrl: BACKEND_URL,
					getAuthToken: async () => {
						const token = await session.authTokens.ensureBackendToken();
						if (!active()) throw new Error('Presentation ended');
						return token.raw;
					},
				});
				const result = await client.evaluate({
					subject: { type: 'key', id }, resource: { type: 'x5c', id, key: x5chain }, action: { name: 'mdoc-reader-auth' },
				});
				return { trusted: active() && result.ok && result.value.decision === true };
			}),
			on('consent', request => {
				const { requestedClaims: claims, families, readerTrust } = request;
				if (!active() || deny || request.docType !== docType || !claims.length ||
					!families.some(f => f.credentialId === id)) return { approved: false };
				return new Promise(resolve => {
					deny = () => resolve({ approved: false });
					setState({ status: 'consent', claims, trusted: readerTrust?.trusted === true, approve() {
						if (approved) return;
						if (!active()) return end('failed');
						approved = claims;
						setState({ status: 'sending' });
						resolve({ approved: true, credentialId: id });
					} });
				});
			}),
			on('sign', async ({ credentialId, disclosedClaims, sessionTranscript }) => {
				if (!active() || signing || credentialId !== id || !approved ||
					JSON.stringify(approved) !== JSON.stringify(disclosedClaims)) throw new Error('No matching approval');
				signing = 'pending';
				const issuerSigned = cborDecode(fromBase64Url(extractIssuerSignedB64(data)));
				const mdoc = parse(cborEncode({ version: '1.0', documents: [{ docType, issuerSigned }], status: 0 }));
				const namespaces = mdoc.documents[0].issuerSigned.nameSpaces;
				const fields = disclosedClaims.map(name => {
					// Native supplies flat identifiers. Never guess between two namespaces.
					const matches = Object.keys(namespaces).filter(ns => namespaces[ns].some(item => item.elementIdentifier === name));
					if (matches.length !== 1 || /'/.test(matches[0] + name)) throw new Error('Cannot resolve requested claim');
					return { path: [`$['${matches[0]}']['${name}']`] };
				});
				const definition = { input_descriptors: [{ id: docType, constraints: { fields } }] };
				// Kotlin sends the bare array. mdl requires SessionTranscriptBytes (tag 24).
				const transcript = cborEncode(new DataItem({ buffer: fromBase64(sessionTranscript) }));
				const { deviceResponseMDoc } = await latest.current.session.keystore.generateDeviceResponseWithProximity(mdoc, definition, transcript);
				if (!active()) throw new Error('Presentation ended');
				const deviceResponse = toBase64(Uint8Array.from(deviceResponseMDoc.encode()));
				signing = 'signed';
				return { deviceResponse };
			}),
			on('complete', async ({ success }) => {
				if (!success || signing !== 'signed' || !active()) return end('failed');
				end();
				const { keystore, api } = latest.current.session;
				setState({ status: 'success' });
				try {
					const [, encrypted, commit] = await keystore.addPresentations([{
						transactionId: WalletStateUtils.getRandomUint32(), audience: 'Proximity Mode', usedCredentialIds: [id], data: '',
					}]);
					if (epoch !== keystore.getWalletSession()) return;
					await api.updatePrivateData(encrypted);
					await commit();
				} catch {
					setState(s => s?.status === 'success' ? { status: 'historyFailed' } : s);
				}
			}),
		];
		stop.current = end;
		setState({ status: 'starting' });
		try {
			const { mdocUri } = await bridge.proximityStart({ mode: 'peripheral' });
			if (!active() || !mdocUri?.startsWith('mdoc:')) return end('failed');
			setState(s => s?.status === 'starting' ? { status: 'qr', qr: mdocUri } : s);
		} catch {
			end('unavailable');
		}
	}

	const supported = bridge?.proximityStart && bridge.proximityStop && bridge.onProximityRequest && selected();
	return { start: supported ? start : undefined, state, close };
}
