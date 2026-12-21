import { useState, useEffect, useContext } from 'react';
import { CredentialVerificationError } from 'wallet-common';
import { compareBy, reverse } from '@/lib/utils';
import { readReceipt } from '@/lib/wallet-core/history';
import CredentialsContext from '@/context/CredentialsContext';
import { logger } from '../logger';

const useFetchPresentations = (keystore, batchId = null, transactionId = null) => {
	const [history, setHistory] = useState([]);
	const { parseCredential, credentialEngine } = useContext(CredentialsContext);

	useEffect(() => {
		let active = true;
		async function fetchPresentations() {
			const stored = await keystore.getAllPresentations() ?? [];
			const rows = stored
				.filter(p => transactionId == null || p.transactionId === Number(transactionId))
				.sort(reverse(compareBy(p => p.presentationTimestampSeconds)))
				.map(presentation => ({ presentation, cards: readReceipt(presentation.data) }));
			if (!rows.length) return [];

			// Receipts are self-contained. Older entries can hold a disclosed credential.
			const needsCredentials = batchId != null || rows.some(({ presentation, cards }) => !cards && presentation.data);
			const credentials = needsCredentials ? await keystore.getAllCredentials() ?? [] : [];
			const byId = new Map(credentials.map(c => [c.credentialId, c]));
			const transactions = new Set(rows.filter(({ presentation: p }) =>
				batchId == null || p.usedCredentialIds.some(id => byId.get(id)?.batchId === Number(batchId))
			).map(({ presentation }) => presentation.transactionId));
			if (!transactions.size) return [];

			const entries = await Promise.all(rows.filter(({ presentation }) => transactions.has(presentation.transactionId))
				.map(async ({ presentation, cards }) => {
					if (cards || !presentation.data) return { presentation, cards: cards ?? [] };
					const first = byId.get(presentation.usedCredentialIds[0]);
					try {
						const parsedCredential = await parseCredential({
							...presentation,
							credentialConfigurationId: first?.credentialConfigurationId ?? null,
							credentialIssuerIdentifier: first?.credentialIssuerIdentifier ?? null,
						});
						const { credentialVerifyingEngine } = await credentialEngine;
						const result = await credentialVerifyingEngine.verify({ rawCredential: presentation.data, opts: {} });
						return {
							presentation, parsedCredential, result,
							isExpired: !result.success && result.error === CredentialVerificationError.ExpiredCredential,
						};
					} catch {
						// Keep the transaction visible if an older credential can no longer be decoded.
						return { presentation, cards: [] };
					}
				}));
			return entries.reduce((groups, entry) => {
				(groups[entry.presentation.transactionId] ??= []).push(entry);
				return groups;
			}, {});
		}

		fetchPresentations().then(result => {
			if (active) setHistory(result);
		}).catch(() => {
			if (active) setHistory([]);
			logger.error('Error fetching presentations');
		});
		return () => { active = false; };
	}, [keystore, batchId, transactionId, credentialEngine, parseCredential]);

	return history;
};

export default useFetchPresentations;
