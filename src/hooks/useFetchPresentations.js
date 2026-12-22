import { useState, useEffect, useContext } from 'react';
import { compareBy, reverse } from '@/lib/utils';
import { logger } from '../logger';

// Context
import CredentialsContext from '@/context/CredentialsContext';

import { CredentialVerificationError } from "wallet-common";

const useFetchPresentations = (keystore, batchId = null, transactionId = null) => {
	const [history, setHistory] = useState([]);
	const { parseCredential, credentialEngine } = useContext(CredentialsContext);

	useEffect(() => {
		let active = true;
		const fetchPresentations = async () => {
			try {
				let presentations = await keystore.getAllPresentations() ?? [];
				if (!active) return;
				if (transactionId != null) {
					presentations = presentations.filter((p) => p.transactionId === Number(transactionId));
				}

				if (presentations.length === 0) {
					setHistory([]);
					return;
				}

				const needCredentials = batchId != null || presentations.some(p => p.data);
				const allCredentials = needCredentials ? await keystore.getAllCredentials() ?? [] : [];
				const credentialById = new Map(
					allCredentials.map(c => [String(c.credentialId), c])
				);

				if (batchId != null) {
					const matching = presentations.filter(p =>
						p.usedCredentialIds.some(id => credentialById.get(String(id))?.batchId === Number(batchId))
					);
					const transactionIds = new Set(matching.map(p => p.transactionId));
					presentations = presentations.filter(p => transactionIds.has(p.transactionId));
				}

				const sorted = presentations.slice()
					.sort(reverse(compareBy(presentation => presentation.presentationTimestampSeconds)));
				const presentationsTransformed = await Promise.allSettled(sorted
					.map(async (presentation) => {
						// Usage-only history has no disclosed credential to parse.
						if (!presentation.data) return { presentation };

						const firstUsedId = String(presentation.usedCredentialIds?.[0] ?? "");
						const firstVC = credentialById.get(firstUsedId);

						const parsedCredential = await parseCredential({
							...presentation,
							credentialConfigurationId: firstVC?.credentialConfigurationId ?? null,
							credentialIssuerIdentifier: firstVC?.credentialIssuerIdentifier ?? null,
						});

						if (!parsedCredential) return { presentation };
						const { credentialVerifyingEngine } = await credentialEngine;
						const result = await credentialVerifyingEngine.verify({ rawCredential: presentation.data, opts: {} });

						return {
							presentation,
							parsedCredential,
							result,
							isExpired: result.success === false && result.error === CredentialVerificationError.ExpiredCredential,
						}
					})
				);
				const presentationsGroupedByTransactionId = presentationsTransformed.reduce((acc, result, i) => {
					const p = result.status === "fulfilled" ? result.value : { presentation: sorted[i] };
					(acc[p.presentation.transactionId] ??= []).push(p);
					return acc;
				}, {});
				if (active) setHistory(sorted.length ? presentationsGroupedByTransactionId : []);
			} catch {
				if (active) setHistory([]);
				logger.error('Error fetching presentations');
			}
		};

		fetchPresentations();
		return () => { active = false; };
	}, [keystore, batchId, transactionId, credentialEngine, parseCredential]);

	return history;
};

export default useFetchPresentations;
