import type { WscdManagerJs } from '@sirosfoundation/wscd-manager-wasm';

export interface CredentialDisplayProperties {
	title: string;
	titles?: Record<string, string>;
	subtitle: string | null;
}

// Keep the Android bridge's required value keys without persisting user data
// in the picker. This supports discovery by type and path, not exact value.
export type SdJwtClaim = {
	path: string;
	value: null;
	display: Record<string, string>;
};

export interface SdJwtRegistryEntry {
	format: 'sd-jwt';
	id: string;
	verifiableCredentialType: string;
	claims: SdJwtClaim[];
	display: CredentialDisplayProperties;
}

export type MdocField = {
	namespace: string;
	identifier: string;
	value: null;
	display: Record<string, string>;
};

export interface MdocRegistryEntry {
	format: 'mdoc';
	id: string;
	docType: string;
	fields: MdocField[];
	display: CredentialDisplayProperties;
}

export type CredentialRegistryEntry = SdJwtRegistryEntry | MdocRegistryEntry;

export interface NativeWrapper {
	proximityStart?(options: { mode: 'peripheral' }): Promise<{ mdocUri: string }>;
	proximityStop?(options: object): Promise<void>;
	onProximityRequest?<K extends keyof ProximityRequests>(name: K, handler: (request: ProximityRequests[K]) => unknown): () => void;
	updateAllCredentials?(credentials: string, callbackUrl?: string): void;
	/** Legacy bridge detected to display an update prompt. Cannot bind a reply to a caller. */
	sendDcApiResponse?(response: string, error?: string): void;
	getDcApiLanguage?(): string;
	getDcApiRequest?(requestId: string): string | null;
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
