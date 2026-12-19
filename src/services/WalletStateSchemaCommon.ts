import type { JWK } from "jose";

export type WalletStateContainerGeneric = WalletStateContainer<WalletState, WalletSessionEvent>;
export interface WalletStateContainer<S extends WalletState, E extends WalletSessionEvent> {
	events: E[];
	S: S;
	lastEventHash: string;
}

export interface WalletState {
	schemaVersion: number,
}

export interface WalletSessionEvent {
	schemaVersion: number,
	parentHash: string,
	eventId: number,
	timestampSeconds: number,
	type: string,
}

export interface WalletStateOperations<S extends WalletState, E extends WalletSessionEvent> {
	initialWalletStateContainer(): WalletStateContainer<S, E>;
	walletStateReducer(state: S, newEvent: E): S;
	calculateEventHash(event: E): Promise<string>;
	mergeDivergentHistoriesWithStrategies(
		mergedByEarlierSchemaVersions: WalletSessionEvent[],
		historyA: E[],
		historyB: E[],
		lastCommonAncestorHashFromEventHistory: string,
	): Promise<E[]>;
}

export class UnsupportedSchemaVersionError extends Error {
	name = "UnsupportedSchemaVersionError";
}

export type CredentialKeyPair = {
	kid: string,
	did: string,
	alg: string,
	publicKey: JWK,
	privateKey: JWK,
}
