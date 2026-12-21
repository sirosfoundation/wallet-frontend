import { WscdManagerJs } from '@sirosfoundation/wscd-manager-wasm';

export interface NativeWrapper {
	updateAllCredentials?(empty: '[]', callbackUrl?: string): void;
	isKeystoreOpen(): Promise<boolean>;
	startScanPhysicalId?(facetecApiUrl?: string): void;
	callWscd(method: keyof WscdManagerJs, ...args: unknown[]): Promise<unknown>;
}
