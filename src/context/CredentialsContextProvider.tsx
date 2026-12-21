import React, { useState, useCallback, useContext, useRef, useEffect, useMemo, useSyncExternalStore } from 'react';
import SessionContext from './SessionContext';
import { initializeCredentialEngine } from "../lib/initializeCredentialEngine";
import { CredentialVerificationError, ParsedCredential } from "wallet-common";
import { AuthZENClient, AuthZENClientConfig } from "@sirosfoundation/authzen-client";
import CredentialsContext, { ExtendedVcEntity, Instance } from "./CredentialsContext";
import { useOpenID4VCIHelper } from "@/lib/services/OpenID4VCIHelper";
import { CurrentSchema, WalletStateExtension } from '@/services/WalletStateSchema';
import { logger } from '../logger';
import { BACKEND_URL } from '@/config';
import { getTenantFromUrlPath } from '@/lib/tenant';
import { useHttpClient } from '@/hooks/useHttpClient';
import { createDeferred } from '@/lib/utils/createDeferred';
import { useTokenStatusLists } from '@/hooks/useTokenStatusLists';
import { deriveTokenBatchStatus, TokenEntity, TokenId } from '@sirosfoundation/token-status-list';
import { getTokenStatusListEntity, isUsableInstance } from '@/lib/verifiable-credentials';
import { forbidsReuse } from '@/lib/openid-reissuance/rules';
import { parseOID4VCIRefreshEntry } from '@/services/extensions/oid4vci-refresh';

type WalletStateCredential = CurrentSchema.WalletStateCredential;


export const CredentialsContextProvider = ({ children }: React.PropsWithChildren) => {
	const { api, keystore, isLoggedIn, authTokens } = useContext(SessionContext);
	const [vcEntityList, setVcEntityList] = useState<ExtendedVcEntity[] | null>(null);
	const [latestCredentials, setLatestCredentials] = useState<Set<number>>(new Set());
	const [currentSlide, setCurrentSlide] = useState<number>(1);
	const httpClient = useHttpClient();
	const helper = useOpenID4VCIHelper();
	const credentialNumber = useRef<number | null>(null)
	const { getCalculatedWalletState } = keystore;
	const [engineDeferred] = useState(() =>
		createDeferred<Awaited<ReturnType<typeof initializeCredentialEngine>>>()
	);
	// engineDeferred lets early consumers await the first initialization.
	// credentialEngine exposes that promise, then the latest successfully
	// initialized engine.
	const [credentialEngine, setCredentialEngine] = useState(
		() => engineDeferred.promise
	);
	// const engineRef = useRef<any>(null);
	const prevIsLoggedIn = useRef<boolean>(null);

	const { getExternalEntity } = api;
	const [pendingTransactions, setPendingTransactions] = useState(null);

	const authzenClient = useMemo(() => {
		const clientConfig: AuthZENClientConfig = {
			httpClient: httpClient,
			baseUrl: BACKEND_URL,
			getAuthToken: async () => (await authTokens.ensureAnonymousToken()).raw,
			tenantId: getTenantFromUrlPath() ?? 'default',
		};
		return new AuthZENClient(clientConfig);
	}, [authTokens, httpClient]);

	const tokenStatusLists = useTokenStatusLists();

	useEffect(() => {
		if (!vcEntityList) return;
		const tokens = new Map<TokenId, TokenEntity>();
		for (const cred of vcEntityList) {
			for (const instance of cred.instances) {
				if (instance.statusList) tokens.set(
					instance.credentialId,
					instance.statusList,
				);
			}
		}

		tokenStatusLists.setTokens(tokens);
	}, [vcEntityList, tokenStatusLists]);


	const subscribeToStatuses = useCallback(
		(onChange: () => void) => tokenStatusLists.subscribe(onChange),
		[tokenStatusLists],
	);
	const getStatuses = useCallback(
		() => tokenStatusLists.getStatuses(),
		[tokenStatusLists],
	);
	const vcEntityStatuses = useSyncExternalStore(subscribeToStatuses, getStatuses);

	/**
	 * Combine VCs with external info, for now just status.
	 */
	const vcEntityListWithDeps = useMemo(
		() =>
			vcEntityList?.map((vc) => {
				const instances = vc.instances.map((i) => ({
					...i,
					status: vcEntityStatuses.get(i.credentialId),
				}));

				return {
					...vc,
					instances,
					usableInstanceCount: instances.filter(isUsableInstance).length,
					status: deriveTokenBatchStatus(instances.map(i => ({
						status: i.status,
						spent: i.sigCount > 0,
					}))),
				};
			}) ?? null,
		[vcEntityList, vcEntityStatuses],
	);

	useEffect(() => {
		if (!getCalculatedWalletState) return;

		const S = getCalculatedWalletState();
		if (!S) return;

		const sessionsWithTx = S.credentialIssuanceSessions.filter(
			(session) => session.credentialEndpoint?.transactionId
		);
		setPendingTransactions(sessionsWithTx);
	}, [getCalculatedWalletState]);

	const initializeEngine = useCallback(async (useCache: boolean) => {
		const trustedCertificates: string[] = [];

		try {
			const engine = await initializeCredentialEngine(
				httpClient,
				authTokens,
				helper,
				() => getExternalEntity("/issuer/all", undefined, useCache).then(res => res.data),
				trustedCertificates,
				useCache,
				(issuerIdentifier: string) => {
					logger.debug(`[CredentialsContext] Issuer metadata resolved for: ${issuerIdentifier}`);
				},
				authzenClient,
			);

			engineDeferred.resolve(engine);
			setCredentialEngine(Promise.resolve(engine));
		} catch (err) {
			engineDeferred.reject(err);
		}
	}, [httpClient, authTokens, helper, getExternalEntity, authzenClient, engineDeferred]);

	useEffect(() => {
		if (httpClient && helper) {
			if (prevIsLoggedIn.current === false && isLoggedIn === true) {
				logger.debug("[CredentialsContext] Detected login transition, initializing without cache");
				initializeEngine(false);
			} else if (isLoggedIn) {
				logger.debug("[CredentialsContext] Initializing on first load with cache");
				initializeEngine(true);
			}
		}
		prevIsLoggedIn.current = isLoggedIn;
	}, [isLoggedIn, httpClient, helper, initializeEngine]);


	const parseCredential = useCallback(async (vcEntity: WalletStateCredential): Promise<ParsedCredential | null> => {
		const engine = await credentialEngine;
		if (!engine) return null;
		try {

			const {
				data,
				credentialIssuerIdentifier,
				credentialConfigurationId,
			} = vcEntity;

			const result = await engine.credentialParsingEngine.parse({
				rawCredential: data,
				credentialIssuer: {
					credentialIssuerIdentifier: credentialIssuerIdentifier,
					credentialConfigurationId: credentialConfigurationId,
				},
			});
			if (result.success) {
				return result.value;
			}
			return null;
		}
		catch (err) {
			logger.error(err);
			return null;
		}

	}, [credentialEngine]);

	const fetchVcData = useCallback(async (batchId?: number): Promise<ExtendedVcEntity[] | null> => {
		const engine = await credentialEngine;
		if (!engine) return null;

		const S = getCalculatedWalletState();
		if (!S) {
			return null;
		}
		const { credentials } = S;
		if (!credentials) {
			return null;
		}

		const { presentations } = S;
		if (!presentations) {
			return null;
		}
		// Create a map of instances grouped by credentialIdentifier
		const instancesMap = credentials.reduce((acc: Record<number, Instance[]>, vcEntity: WalletStateCredential) => {
			if (!acc[vcEntity.batchId]) {
				acc[vcEntity.batchId] = [];
			}

			const statusList = getTokenStatusListEntity(vcEntity.data, vcEntity.format);

			acc[vcEntity.batchId].push({
				instanceId: vcEntity.instanceId,
				credentialId: vcEntity.credentialId,
				sigCount: presentations.filter(x => x.usedCredentialIds.includes(vcEntity.credentialId)).length,
				statusList,
			});
			return acc;
		}, {});

		const { credentialVerifyingEngine } = engine;
		// Filter and map the fetched list in one go
		let filteredVcEntityList = await Promise.all(
			credentials
				.filter((credential) => {
					// Apply filtering by batchId if provided
					if (batchId && credential.batchId !== batchId) {
						return false;
					}
					// Include only the first instance (instanceId === 0)
					return credential.instanceId === 0;
				})
				.map(async (credential) => {
					// Parse the credential to get parsedCredential
					const parsedCredential = await parseCredential(credential);
					if (parsedCredential === null) { // filter out the non parsable credentials
						return null;
					}
					const result = await credentialVerifyingEngine.verify({ rawCredential: credential.data, opts: {} });

					// History moved over from a renewed batch predates this one and is not usage.
					const signed = parsedCredential.validityInfo?.signed;
					const issuedAtSeconds = signed ? Math.floor(signed.getTime() / 1000) : 0;
					const instances: Instance[] = instancesMap[credential.batchId].map(({ credentialId, ...instance }) => ({
						...instance,
						credentialId,
						sigCount: presentations.filter((p) =>
							p.usedCredentialIds.includes(credentialId) &&
							p.presentationTimestampSeconds >= issuedAtSeconds
						).length,
					}));

					// Attach the instances array from the map and add parsedCredential
					return {
						...credential,
						instances,
						parsedCredential,
						isExpired: result.success === false && result.error === CredentialVerificationError.ExpiredCredential,
						isBatchExhausted: instances.length > 1 && instances.every((i) => i.sigCount > 0),
						isReuseForbidden: forbidsReuse(
							parseOID4VCIRefreshEntry(
								S.extensions?.[WalletStateExtension.OID4VCI_REFRESH]?.[String(credential.batchId)],
							)?.reusePolicy,
						),
						sigCount: instances.reduce((acc, curr) => acc + curr.sigCount, 0),
						// Statuses aren't known yet; vcEntityListWithDeps recounts with them.
						usableInstanceCount: instances.filter(isUsableInstance).length,
					};
				})
		);
		filteredVcEntityList = filteredVcEntityList.filter((vcEntity) => vcEntity !== null);

		// Sorting by id
		filteredVcEntityList.reverse();
		return filteredVcEntityList;
	}, [getCalculatedWalletState, parseCredential, credentialEngine]);


	const getData = useCallback(async () => {
		try {
			const storedCredentials = await fetchVcData();
			if (storedCredentials != null && (credentialNumber.current !== null && storedCredentials.length > credentialNumber.current)) {
				setLatestCredentials(storedCredentials.length > 0 ? new Set([storedCredentials[0].batchId]) : new Set());
				setTimeout(() => {
					setLatestCredentials(new Set());
				}, 2000);
			}
			setVcEntityList((prev) => {
				if (
					!prev ||
					prev.length !== storedCredentials.length ||
					prev.some((vc, i) => {
						const next = storedCredentials[i];
						return vc.batchId !== next.batchId
							|| vc.sigCount !== next.sigCount
							|| vc.isExpired !== next.isExpired
							|| vc.isBatchExhausted !== next.isBatchExhausted
							|| vc.isReuseForbidden !== next.isReuseForbidden;
					})
				) {
					return storedCredentials;
				}
				return prev;
			});
			credentialNumber.current = storedCredentials?.length;

		} catch (error) {
			logger.error('Failed to fetch data', error);
		}
	}, [fetchVcData, setVcEntityList]);

	const removeCredential = useCallback((batchId: number) => {
		setVcEntityList((prev) => (prev ? prev.filter((vc) => vc.batchId !== batchId) : prev));
	}, []);

	useEffect(() => {
		if (!getCalculatedWalletState || !isLoggedIn) {
			return;
		}
		logger.debug("Triggerring getData()")
		getData();
	}, [getData, getCalculatedWalletState, credentialEngine, isLoggedIn]);

	const value = useMemo(() => ({
		vcEntityList: vcEntityListWithDeps,
		latestCredentials,
		fetchVcData,
		getData,
		currentSlide,
		setCurrentSlide,
		parseCredential,
		credentialEngine,
		pendingTransactions,
		removeCredential,
	}), [
		vcEntityListWithDeps,
		latestCredentials,
		fetchVcData,
		getData,
		currentSlide,
		setCurrentSlide,
		parseCredential,
		credentialEngine,
		pendingTransactions,
		removeCredential
	]);

	return (
		<CredentialsContext.Provider value={value}>
			{children}
		</CredentialsContext.Provider>
	);
};
