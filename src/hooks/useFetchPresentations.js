import { useState, useEffect, useContext } from 'react';
import { CredentialVerificationError } from 'wallet-common';
import { compareBy, reverse } from '@/lib/utils';
import CredentialsContext from '@/context/CredentialsContext';
import { logger } from '../logger';

const useFetchPresentations = (keystore, batchId = null, transactionId = null) => {
	const [history, setHistory] = useState([]);
	const { parseCredential, credentialEngine } = useContext(CredentialsContext);

	useEffect(() => {
		let active = true;

		async function fetchPresentations() {
			try {
				const stored = await keystore.getAllPresentations() ?? [];
				let rows = stored
					.filter(p => transactionId == null || p.transactionId === Number(transactionId))
					.sort(reverse(compareBy(p => p.presentationTimestampSeconds)));

				const needsCredentials = batchId != null || rows.some(p => p.data);
				const credentials = needsCredentials ? await keystore.getAllCredentials() ?? [] : [];
				const byId = new Map(credentials.map(c => [c.credentialId, c]));

				if (batchId != null) {
					const transactions = new Set(rows.filter(p =>
						p.usedCredentialIds.some(id => byId.get(id)?.batchId === Number(batchId))
					).map(p => p.transactionId));
					rows = rows.filter(p => transactions.has(p.transactionId));
				}

				const entries = await Promise.all(rows.map(presentation =>
					loadEntry(presentation, byId.get(presentation.usedCredentialIds[0]))
				));
				const groups = {};
				for (const entry of entries) {
					(groups[entry.presentation.transactionId] ??= []).push(entry);
				}
				if (active) setHistory(entries.length ? groups : []);
			} catch {
				if (active) setHistory([]);
				logger.error('Error fetching presentations');
			}
		}

		async function loadEntry(presentation, credential) {
			// Only older entries contain a disclosed credential. Never display
			// the current credential as a record of what was actually shared.
			if (!presentation.data) return { presentation };
			try {
				const parsedCredential = await parseCredential({
					...presentation,
					credentialConfigurationId: credential?.credentialConfigurationId ?? null,
					credentialIssuerIdentifier: credential?.credentialIssuerIdentifier ?? null,
				});
				if (!parsedCredential) return { presentation };
				const { credentialVerifyingEngine } = await credentialEngine;
				const result = await credentialVerifyingEngine.verify({
					rawCredential: presentation.data,
					opts: {},
				});
				return {
					presentation,
					parsedCredential,
					result,
					isExpired: !result.success && result.error === CredentialVerificationError.ExpiredCredential,
				};
			} catch {
				return { presentation };
			}
		}

		void fetchPresentations();
		return () => { active = false; };
	}, [keystore, batchId, transactionId, credentialEngine, parseCredential]);

	return history;
};

export default useFetchPresentations;
