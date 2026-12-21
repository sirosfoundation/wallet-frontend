// CredentialsContext.ts
import { CurrentSchema } from '@/services/WalletStateSchema';
import { TokenEntity, TokenStatus } from '@sirosfoundation/token-status-list';
import { createContext } from 'react';
import { ParsedCredential, ParsingEngineI, CredentialVerifier } from 'wallet-common';

type WalletStateCredential = CurrentSchema.WalletStateCredential;

type CredentialEngine = {
	credentialParsingEngine: ParsingEngineI;
	sdJwtVerifier: CredentialVerifier;
	msoMdocVerifier: CredentialVerifier;
};

export type Instance = {
	credentialId: number;
	instanceId: number;
	sigCount: number;
	statusList?: TokenEntity;
	status?: TokenStatus;
}

export type ExtendedVcEntity = WalletStateCredential & {
	parsedCredential: ParsedCredential;
	isExpired: boolean;
	isBatchExhausted: boolean;
	isReuseForbidden: boolean;
	instances: Instance[];
	sigCount: number; // calculate usage by parsing all presentation history
	usableInstanceCount: number;
	status?: TokenStatus;
}

export type CredentialsContextValue = {
	/**
	 * Loaded credentials, or null while they are still being fetched.
	 *
	 * Nullable on purpose: CredentialsContextProvider initialises this to null
	 * and only populates it once the credential engine has parsed the wallet's
	 * store. This type previously claimed ExtendedVcEntity[], which let
	 * consumers call array methods on it with no complaint from the compiler -
	 * the presentation flow did exactly that and crashed with "Cannot read
	 * properties of null (reading 'filter')" whenever a verifier-initiated
	 * request arrived before the first load finished.
	 */
	vcEntityList: ExtendedVcEntity[] | null;
	latestCredentials: Set<number>;
	fetchVcData: (credentialId?: number) => Promise<ExtendedVcEntity[] | null>;
	getData: (shouldPoll?: boolean) => Promise<void>;
	removeCredential: (batchId: number) => void;
	currentSlide: number;
	setCurrentSlide: (slide: number) => void;
	parseCredential: (credential: WalletStateCredential) => Promise<ParsedCredential | null>;
	credentialEngine: Promise<CredentialEngine>;
	pendingTransactions: Record<string, any>;
};

const CredentialsContext = createContext<CredentialsContextValue | null>(null);

export default CredentialsContext;
