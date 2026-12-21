// Copyright 2026 SIROS Foundation. BSD 2-Clause License.
import type {
	AvailableCredential, IssuanceOutcome, JsonValue, TxCodePrompt, WalletHost, WasmEngineConfig,
} from '@sirosfoundation/siros-wallet-core';
import type { IWscdManagerClient } from '@/lib/wscd-manager';
import type { CurrentSchema } from '@/services/WalletStateSchema';
import type { SessionContextValue } from '@/context/SessionContext';
import { localProofs, protectedOpening, type OID4VCIFlowResult } from '@/lib/openid-flow/types/OID4VCITypes';
import type { ParsingEngineI, VerifiableCredentialFormat } from 'wallet-common';
import { publicMetadata } from '@/services/WalletStateView';
import { notify } from '@/context/notifier';
import { Declined, loadWalletCore, withWallet } from './load';

export type OfferReview = { issuer: string; configurations: readonly AvailableCredential[] };
export type IssuedCopy = Omit<CurrentSchema.WalletStateCredential, 'credentialId'>;
export type IssuanceServices = Pick<WasmEngineConfig, 'fetch' | 'pdp'> & {
	account: string;
	signal: AbortSignal;
	check(): void;
	keys: Pick<IWscdManagerClient, 'generateKeypairs' | 'signApproved'>;
	review(offer: OfferReview): Promise<readonly string[] | null>;
	txCode(prompt: TxCodePrompt): Promise<string>;
	save(copies: IssuedCopy[], check: () => void): Promise<void>;
	authorization?: { redirectUri: string; authorize(url: string): Promise<string> };
};

/** Store all reviewed configurations in one encrypted wallet update. */
export async function saveIssuedCopies(
	current: () => Pick<SessionContextValue, 'keystore' | 'api'>, copies: IssuedCopy[], check: () => void,
) {
	check();
	const [, encrypted, commit] = await current().keystore.addCredentials(copies);
	check();
	await current().api.updatePrivateData(encrypted);
	check();
	await commit();
	check();
	notify('newCredential');
}

function issuanceMetadata(configuration?: string, response?: string, issuer_display?: string) {
	return Object.entries({ configuration, response, issuer_display })
		.flatMap(([name, value]) => value ? [{ type: 'org.siros.issuance.' + name, value }] : []);
}

// The issuer signature and holder key have already been checked. Keep the
// original encrypted-store representation, never a second copy of the seed.
async function withOpening(metadata: CurrentSchema.CredentialMetadataEntry[], format: string,
	data: string, entries?: JsonValue) {
	if (entries === undefined) return metadata;
	if (format !== 'mso_mdoc' || !Array.isArray(entries)) throw new Declined();
	const { proofSeed } = await loadWalletCore();
	proofSeed(data, entries).fill(0);
	return [...metadata, { type: 'auxiliary_data', value: entries }];
}

function record(value: JsonValue | undefined) {
	return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
}

// Only forward display data to registration. Response metadata may also contain wallet secrets.
function displayData(value: unknown) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return;
	const fields = Object.entries(value).filter(([name]) => name === 'display' || name === 'claims');
	if (fields.length) return publicMetadata(Object.fromEntries(fields));
}

type ReceiptServices = Pick<IssuanceServices, 'account' | 'check' | 'fetch' | 'pdp' | 'review'>;

/** Backend orchestration ends here. Resolve the configuration independently and bind each
 * accepted copy to the keys this wallet supplied in the corresponding signing round. */
export async function prepareRemoteIssuance(
	receipt: OID4VCIFlowResult,
	services: ReceiptServices,
	parser: Pick<ParsingEngineI, 'parse'>,
	holderKey: (data: string, format: VerifiableCredentialFormat) => Promise<string | undefined>,
) {
	const { check, account } = services;
	const { credentialIssuerIdentifier: issuer, credentials, selectedCredentialConfigurationId: defaultId } = receipt;
	check();
	if (!receipt.success || !issuer?.startsWith('https://') || !credentials?.length) throw new Declined();
	const batches = new Map<string, typeof credentials>();
	for (const entry of credentials) {
		const id = entry.credentialConfigurationId ?? defaultId;
		if (typeof id !== 'string' || !id || typeof entry.credential !== 'string' || !entry.credential) throw new Declined();
		const batch = batches.get(id) ?? [];
		batch.push(entry);
		batches.set(id, batch);
	}
	const proofs = receipt[localProofs];
	if (proofs?.has('') && (batches.size !== 1 || proofs.size !== 1)) throw new Declined();
	const resolved = await services.pdp.resolve?.({ uri: issuer, resource_type: 'credential_issuer' });
	check();
	const metadata = record(resolved?.metadata);
	const configurations = record(metadata?.credential_configurations_supported);
	if (!metadata || metadata.credential_issuer !== issuer || !configurations) throw new Declined();
	const offers = Array.from(batches, ([id, batch]) => {
		const config = record(configurations[id]);
		if (!config || typeof config.format !== 'string') throw new Declined();
		publicMetadata(config);
		const display = record(config.credential_metadata)?.display ?? config.display;
		const delivery = record(config.auxiliary_data_supported)?.to_wallet;
		if (delivery !== undefined && (!Array.isArray(delivery) || delivery.length !== 1)) throw new Declined();
		if (batch.some(entry => (entry[protectedOpening] !== undefined) !== (delivery !== undefined))) {
			throw new Declined();
		}
		const choice = {
			id, format: config.format, display: Array.isArray(display) ? display[0] : undefined,
			doc_type: typeof config.doctype === 'string' ? config.doctype : undefined,
			vct: typeof config.vct === 'string' ? config.vct : undefined,
		} satisfies AvailableCredential;
		return { config, choice, batch };
	});
	const selected = await services.review({ issuer, configurations: structuredClone(offers.map(o => o.choice)) });
	check();
	if (!selected?.length || selected.some(id => !batches.has(id)) || new Set(selected).size !== selected.length) {
		throw new Declined();
	}

	const copies: IssuedCopy[] = [];
	const warnings = new Set<string>();
	const accepted: typeof credentials = [];
	let batchId = Date.now();
	for (const { config, choice, batch } of offers) {
		const { id, format } = choice;
		if (!selected.includes(id)) continue;
		const evidence = proofs?.get(id) ?? proofs?.get('');
		if (evidence && (evidence.account !== account || evidence.issuer !== issuer)) throw new Declined();
		const credentialIssuer = { credentialIssuerIdentifier: issuer, credentialConfigurationId: id };
		const sdJwt = format === 'dc+sd-jwt' || format === 'vc+sd-jwt';
		const diip = format === 'vc+sd-jwt' && !choice.vct && !!record(config.credential_definition);
		let identity: string | undefined;
		for (const entry of batch) {
			check();
			const parsed = await parser.parse({ rawCredential: entry.credential, credentialIssuer });
			check();
			if (!parsed.success) throw new Declined();
			const { credential, issuer: parsedIssuer } = parsed.value.metadata;
			const compatible = diip ? credential.format === 'vcdm2+sd-jwt' :
				sdJwt ? 'vct' in credential && !!choice.vct && credential.vct === choice.vct :
				credential.format === format;
			if (!compatible || (entry.format && entry.format !== format) ||
				(entry.vct && entry.vct !== choice.vct) ||
				('doctype' in credential && credential.doctype !== choice.doc_type)) throw new Declined();
			const current = JSON.stringify([credential.format, parsedIssuer.id,
				'type' in credential ? [...credential.type].sort() : null]);
			identity ??= current;
			if (identity !== current) throw new Declined();
			for (const { code } of parsed.value.warnings ?? []) warnings.add(code);
		}

		const data = batch.map(c => c.credential);
		const coreFormat = format === 'mso_mdoc' || (sdJwt && !diip);
		const keys = evidence?.keys ?? [];
		const proofTypes = record(config.proof_types_supported);
		if (coreFormat && !keys.length && proofTypes && Object.keys(proofTypes).length) throw new Declined();
		const bindings = coreFormat
			? await (await loadWalletCore()).verifyIssued(issuer, choice, data, keys, services)
			: undefined;
		check();
		if (bindings && bindings.length !== batch.length) throw new Declined();
		for (const [instanceId, entry] of batch.entries()) {
			const binding = bindings?.[instanceId];
			if (coreFormat && keys.length && !binding?.key_id) throw new Declined();
			const kid = diip ? await holderKey(entry.credential, format as VerifiableCredentialFormat) : binding?.key_id;
			check();
			const sources = issuanceMetadata(
				displayData(config.credential_metadata ?? config), displayData(entry.credentialMetadata),
				Array.isArray(metadata.display) ? publicMetadata(metadata.display) : undefined,
			);
			const storedMetadata = await withOpening(sources, format, entry.credential, entry[protectedOpening]);
			check();
			copies.push({ ...credentialIssuer, data: entry.credential, kid: kid ?? '', format, batchId, instanceId,
				...(storedMetadata.length ? { metadata: storedMetadata } : {}) });
			accepted.push(entry);
		}
		batchId++;
	}
	return { copies, warnings: [...warnings].map(code => ({ code })), accepted };
}

/** One local issuance. Review and storage see no authorization codes, tokens or private keys. */
export async function issue(offer: string, services: IssuanceServices): Promise<IssuanceOutcome> {
	const { account, signal, keys, authorization } = services;
	function check() {
		signal.throwIfAborted();
		services.check();
	}
	check();
	const { WasmEngine, verifyIssued } = await loadWalletCore();
	const approved = new Map<string, AvailableCredential>();
	const pending = new Map<string, string>();
	const signed = new Map<string, string>();
	let owner: { flow: string; issuer: string; code?: TxCodePrompt };
	let authorizationUrl: string | undefined;
	let saved = false;
	function requireFlow(flow: string) {
		check();
		if (!owner || owner.flow !== flow || saved) throw new Declined();
	}
	function requireChoice(flow: string, id?: string) {
		requireFlow(flow);
		const choice = id && approved.get(id);
		if (!choice) throw new Declined();
		return choice;
	}
	const host: WalletHost = {
		async credentialSelection(ask) {
			check();
			const issuer = ask.credential_issuer;
			if (owner || !issuer || !issuer.startsWith('https://')) throw new Declined();
			const configurations = ask.available.filter(c =>
				c.format === 'mso_mdoc' ? c.doc_type?.trim() :
					(c.format === 'dc+sd-jwt' || c.format === 'vc+sd-jwt') && c.vct?.trim(),
			);
			if (new Set(configurations.map(c => c.id)).size !== configurations.length) throw new Declined();
			if (!configurations.length) throw new Error('Unsupported credential offer');
			const choices = await services.review({ issuer, configurations: structuredClone(configurations) });
			check();
			if (!choices?.length) throw new Declined();
			for (const id of choices) {
				const config = configurations.find(c => c.id === id);
				if (!config || approved.has(id)) throw new Declined();
				approved.set(id, config);
			}
			owner = { flow: ask.flow_id, issuer, code: ask.tx_code };
			return { credential_configuration_ids: [...approved.keys()] };
		},
		async txCode({ flow_id }) {
			requireFlow(flow_id);
			const code = owner.code;
			if (!code) throw new Declined();
			owner.code = undefined;
			const answer = await services.txCode(code);
			requireFlow(flow_id);
			return answer;
		},
		async openAuthorization({ flow_id, url }) {
			requireFlow(flow_id);
			if (!authorization || authorizationUrl) throw new Declined();
			authorizationUrl = url;
		},
		async signingKey(ask) {
			const choice = requireChoice(ask.flow_id, ask.credential_configuration_id);
			if (ask.key_id || ask.algorithm !== 'ES256') throw new Declined();
			const [{ kid, publicKey }] = await keys.generateKeypairs(1);
			requireFlow(ask.flow_id);
			const { kty, crv, x, y } = publicKey;
			if (kty !== 'EC' || crv !== 'P-256' || !x || !y || !kid || pending.has(kid) || signed.has(kid)) {
				throw new Declined();
			}
			pending.set(kid, choice.id);
			return { jwk: { kty, crv, x, y, kid } };
		},
		async sign(ask) {
			const choice = requireChoice(ask.flow_id, ask.credential_configuration_id);
			const kid = ask.key_id;
			if (ask.purpose !== 'key_proof' || ask.algorithm !== 'ES256' || !kid || pending.get(kid) !== choice.id) {
				throw new Declined();
			}
			pending.delete(kid);
			const signature = await keys.signApproved(kid, new Uint8Array(ask.to_sign), ask.algorithm, check);
			requireFlow(ask.flow_id);
			signed.set(kid, choice.id);
			return { signature: Array.from(signature) };
		},
		async receiveIssuance(receipt) {
			requireFlow(receipt.flow_id);
			if (owner.issuer !== receipt.credential_issuer || !receipt.batches.length || receipt.renewal) throw new Declined();
			const copies: IssuedCopy[] = [];
			const start = Date.now();
			for (const [index, batch] of receipt.batches.entries()) {
				const choice = requireChoice(receipt.flow_id, batch.credential_configuration_id);
				if (batch.format !== choice.format || batch.protected.secret_seed !== undefined) throw new Declined();
				approved.delete(choice.id);
				const bindings = await verifyIssued(owner.issuer, choice, batch.credentials.map(c => c.data), batch.proof_keys, services);
				requireFlow(receipt.flow_id);
				if (!bindings.length || bindings.length !== batch.credentials.length) throw new Declined();
				const sources = issuanceMetadata(batch.configuration, batch.response, receipt.issuer_display);
				for (const [instanceId, credential] of batch.credentials.entries()) {
					const key = bindings[instanceId];
					const kid = key?.key_id ?? '';
					if (key && (!kid || signed.get(kid) !== choice.id)) throw new Declined();
					signed.delete(kid);
					const shared = batch.protected.auxiliary_data;
					const own = credential.auxiliary_data;
					if (shared !== undefined && own !== undefined) throw new Declined();
					const entries = own === undefined ? shared : own;
					if (entries !== undefined && !batch.protected.encrypted) throw new Declined();
					const metadata = await withOpening(sources, batch.format, credential.data, entries);
					requireFlow(receipt.flow_id);
					copies.push({
						data: credential.data, kid, format: batch.format, batchId: start + index, instanceId,
						credentialIssuerIdentifier: owner.issuer, credentialConfigurationId: choice.id, metadata,
					});
				}
			}
			await services.save(copies, check);
			saved = true;
		},
	};

	check();
	return withWallet(WasmEngine, account, services, host, async wallet => {
		const initial = await wallet.issue(authorization ? { uri: offer, authorization: { redirectUri: authorization.redirectUri } } : offer);
		check();
		if (initial.status === 'cancelled') return initial;
		let result = initial;
		if (initial.status === 'authorization_required') {
			if (!authorization || !authorizationUrl) throw new Declined();
			const redirect = await authorization.authorize(authorizationUrl);
			check();
			result = await wallet.resume(redirect);
			check();
		}
		if (result.status === 'issued' && !saved) throw new Declined();
		return result;
	});
}
