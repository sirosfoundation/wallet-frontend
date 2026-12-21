import { useState, useEffect, useContext } from 'react';
import { compareBy, reverse } from '@/lib/utils';
import { logger } from '../logger';

// Context
import CredentialsContext from '@/context/CredentialsContext';
import { readProofReceipt } from '@/components/flows/PresentCredentialsFlow/proofReview';

import { CredentialVerificationError } from "wallet-common";

const useFetchPresentations = (keystore, batchId = null, transactionId = null) => {
	const [history, setHistory] = useState([]);
	const { parseCredential, credentialEngine } = useContext(CredentialsContext);

	useEffect(() => {
		const fetchPresentations = async () => {
			logger.debug('FetchPresentations');
			try {
				let presentations = await keystore.getAllPresentations();
				if (presentations.length === 0) {
					setHistory([]);
					return;
				}

				const allCredentials = (await keystore.getAllCredentials()) || [];
				const credentialById = new Map(
					allCredentials.map(c => [String(c.credentialId), c])
				);

				if (batchId) {
					const instances = allCredentials.filter((credential) => credential.batchId === parseInt(batchId));
					const credentialsIds = instances.map((instance) => instance.credentialId);

					const transactionIds = presentations.filter((p) =>
						credentialsIds.reduce((acc, val) => acc || p.usedCredentialIds.includes(val), false)
					).map(p => p.transactionId);

					presentations = presentations.filter((p) =>
						transactionIds.includes(p.transactionId)
					);

					if (presentations.length === 0) {
						setHistory([]);
						return;
					}
				}

				if (transactionId) {
					presentations = presentations.filter((p) => p.transactionId === parseInt(transactionId));
					if (presentations.length === 0) {
						setHistory([]);
						return;
					}
				}

				const presentationsTransformed = await Promise.all(presentations
					.sort(reverse(compareBy(presentation => presentation.presentationTimestampSeconds)))
					.map(async (presentation) => {
						const receipt = readProofReceipt(presentation.data);
						if (receipt) return { presentation, ...receipt };

						const firstUsedId = String(presentation.usedCredentialIds?.[0] ?? "");
						const firstVC = credentialById.get(firstUsedId);

						const parsedCredential = await parseCredential({
							...presentation,
							credentialConfigurationId: firstVC?.credentialConfigurationId ?? null,
							credentialIssuerIdentifier: firstVC?.credentialIssuerIdentifier ?? null,
						});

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
				const presentationsGroupedByTransactionId = presentationsTransformed.reduce((acc, p) => {
					acc[p.presentation.transactionId] = acc[p.presentation.transactionId] ? [...acc[p.presentation.transactionId], p] : [p];
					return acc;
				}, {});
				setHistory(presentationsGroupedByTransactionId);
			} catch (error) {
				logger.error('Error fetching presentations:', error);
			}
		};

		fetchPresentations();
	}, [keystore, batchId, transactionId, credentialEngine, parseCredential]);

	return history;
};

export default useFetchPresentations;
