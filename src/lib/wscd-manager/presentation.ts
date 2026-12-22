// Copyright 2026 SIROS Foundation. BSD 2-Clause License.
import type { PresentationSigningRequest } from '@sirosfoundation/siros-wallet-core/session.js';
import type { IWscdManagerClient } from './types';

// Deliberately absent from the shared WSCD interface and entry point.
export const presentationOperation = Symbol('wallet-core presentation');

interface PresentationClient extends IWscdManagerClient {
	[presentationOperation]?(request: PresentationSigningRequest): Promise<Uint8Array>;
}

export async function signPresentation(client: PresentationClient, request: PresentationSigningRequest) {
	if (!client[presentationOperation]) throw new Error('Presentation signing unavailable');
	return client[presentationOperation](request);
}
