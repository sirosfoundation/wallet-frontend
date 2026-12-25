import type { WscdManagerJs } from '@sirosfoundation/wscd-manager-wasm';

export interface CredentialDisplayProperties {
	title: string;
	titles?: Record<string, string>;
	subtitles?: Record<string, string>;
	claimLabels?: Record<string, Record<string, string>>;
	subtitle: string | null;
}

export type CredentialRegistryEntry = { id: string; credentialId?: string; shape: { systems: string[]; ordinary: boolean }; display: CredentialDisplayProperties } & (
	| { format: 'sd-jwt'; verifiableCredentialType: string; ancestors?: string[] }
	| { format: 'mdoc'; docType: string }
);

export interface NativeWrapper {
	proximityStart?(options: { mode: 'peripheral' }): Promise<{ mdocUri: string }>;
	proximityStop?(options: object): Promise<void>;
	onProximityRequest?<K extends keyof ProximityRequests>(name: K, handler: (request: ProximityRequests[K]) => unknown): () => void;
	updateAllCredentials?(credentials: string, callbackUrl?: string): void;
	/** Legacy bridge detected to display an update prompt. Cannot bind a reply to a caller. */
	sendDcApiResponse?(response: string, error?: string): void;
	getDcApiLanguage?(): string;
	getDcApiRequest?(requestId: string): string | null;
	completeDcApiRequest?(requestId: string): void;
	sendDcApiResponseForRequest?(requestId: string, response: string, error?: string): boolean;
	isKeystoreOpen(): Promise<boolean>;
	startScanPhysicalId?(facetecApiUrl?: string): void;
	callWscd(method: keyof WscdManagerJs, ...args: unknown[]): Promise<unknown>;
}

interface ProximityRequests {
	credentials: null;
	readerTrust: { x5chain: string[] };
	consent: {
		docType: string;
		requestedClaims: string[];
		families: { credentialId: number }[];
		readerTrust?: { trusted: boolean } | null;
	};
	sign: { credentialId: number; disclosedClaims: string[]; sessionTranscript: string };
	complete: { success: boolean };
}
