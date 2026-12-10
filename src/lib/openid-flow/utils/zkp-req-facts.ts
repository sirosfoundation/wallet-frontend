/**
 * The request half of a `zkp_req` presentation: reading the verifier's request
 * for the facts the presenter needs.
 *
 * The presenter takes those facts as explicit inputs and trusts them, because
 * whoever validated the request checked them first — the signed request object,
 * the response mode, the trust evaluation. This module only reads what was
 * already verified; `zkp-req-policy.ts` is what decides whether a request may
 * proceed at all, and it runs before any of this.
 *
 * What it does NOT do is judge the query. That reading belongs to the presenter
 * wasm (`reviewZkpReqRequest`), which is the only implementation of `zkp_req`
 * the wallet has, and the ZKP service routes to it.
 */

import {
	buildOid4vpDcApiSessionTranscript,
	buildOid4vpSessionTranscript,
} from '@/lib/verifiable-credentials';
import { secretSeedOf } from '@/lib/verifiable-credentials';
import type { VerifierIdForm, ZkpQueryFacts, ZkpRequestFacts } from '@/lib/zkp-service';
import { ZKP_REQ_FORMAT } from './zkp-req-policy';

/**
 * The element a nym_auth attestation carries its seed commitment under. The
 * seed is stored against `[doctype, ssc]`, so a reader needs both halves and
 * the doctype comes from the query's own `meta`.
 */
export const SEED_COMMITMENT_ELEMENT = 'ssc';

/** One `zkp_req` credential query, by the DCQL id the response keys it under. */
export interface ZkpReqQueryEntry {
	queryId: string;
	query: Record<string, unknown>;
}

/** The `zkp_req` credential queries of a DCQL query, in the verifier's order. */
export function zkpReqQueriesOf(dcqlQuery: unknown): ZkpReqQueryEntry[] {
	const credentials = (dcqlQuery as { credentials?: unknown } | null | undefined)?.credentials;
	if (!Array.isArray(credentials)) return [];

	return credentials.flatMap((credential) => {
		if (!credential || typeof credential !== 'object') return [];
		const query = credential as Record<string, unknown>;
		if (query.format !== ZKP_REQ_FORMAT) return [];
		if (typeof query.id !== 'string' || query.id === '') return [];
		return [{ queryId: query.id, query }];
	});
}

/**
 * The systems the verifier will accept, in its own order of preference
 * (`zkp_req`, Section 1.2).
 */
export function acceptedSystems(clientMetadata: unknown): string[] {
	const entry = (
		clientMetadata as
			| { vp_formats_supported?: { zkp_req?: { system_id_values?: unknown } } }
			| null
			| undefined
	)?.vp_formats_supported?.zkp_req?.system_id_values;

	return Array.isArray(entry) ? entry.filter((id): id is string => typeof id === 'string') : [];
}

/**
 * A system both sides accept, in the verifier's order of preference — its
 * order, not the wallet's, because the preference is the verifier's to state
 * (Section 1.3).
 *
 * `undefined` when the wallet loaded no artifact for anything the verifier
 * accepts, which is `vp_formats_not_supported` and not a failure to hide.
 */
export function chooseSystem(
	clientMetadata: unknown,
	loaded: readonly string[],
): string | undefined {
	const held = new Set(loaded);
	return acceptedSystems(clientMetadata).find((system) => held.has(system));
}

/** The channel a request arrived on, which decides which handover it gets. */
export type ZkpChannel =
	| { kind: 'response_uri'; clientId: string; responseUri: string; nonce: string }
	| { kind: 'dc_api'; origin: string; nonce: string };

/**
 * The `Handover` of the channel, CBOR (OpenID4VP 1.0, B.2.6).
 *
 * It is the same handover the mdoc path puts in its session transcript — the
 * third element of it — so the two presentations are bound to the session the
 * same way, by construction rather than by agreement.
 */
export async function handoverFor(
	channel: ZkpChannel,
	jwkThumbprint?: string,
): Promise<Uint8Array> {
	const transcript =
		channel.kind === 'response_uri'
			? await buildOid4vpSessionTranscript({
					clientId: channel.clientId,
					responseUri: channel.responseUri,
					nonce: channel.nonce,
					jwkThumbprint: jwkThumbprint ?? null,
				})
			: await buildOid4vpDcApiSessionTranscript({
					origin: channel.origin,
					nonce: channel.nonce,
					jwkThumbprint: jwkThumbprint ?? null,
				});

	return transcript.handover.encode();
}

/**
 * The `verifier_id` and its form, from the request's `client_id`.
 *
 * `x509_san_dns:verifier.example` carries its form as a prefix and the
 * identifier after it; anything else is a semantic identifier, stated as it
 * came. The presenter parses both and refuses what it cannot read, so nothing
 * is validated twice here.
 */
export function verifierIdOf(clientId: string): {
	verifierIdForm: VerifierIdForm;
	verifierId: string;
} {
	const prefix = 'x509_san_dns:';
	return clientId.startsWith(prefix)
		? { verifierIdForm: 'x509_san_dns', verifierId: clientId }
		: { verifierIdForm: 'semantic', verifierId: clientId };
}

/** Why no facts could be built. */
export type ZkpFactsRefusal = 'no_usable_system';

/**
 * The facts for one `zkp_req` query, ready for the presenter.
 *
 * `loaded` is what the wallet can actually prove with — the artifacts the ZKP
 * service loaded — so a verifier that accepts only systems this wallet has no
 * circuits for is refused here rather than inside the proof.
 */
export async function zkpRequestFactsFor({
	query,
	clientMetadata,
	channel,
	jwkThumbprint,
	loaded,
}: {
	query: Record<string, unknown>;
	clientMetadata: unknown;
	channel: ZkpChannel;
	jwkThumbprint?: string;
	loaded: readonly string[];
}): Promise<{ facts: ZkpRequestFacts } | { refusal: ZkpFactsRefusal }> {
	const system = chooseSystem(clientMetadata, loaded);
	if (!system) return { refusal: 'no_usable_system' };

	const clientId = channel.kind === 'response_uri' ? channel.clientId : channel.origin;

	return {
		facts: {
			system,
			query,
			clientMetadata,
			handover: await handoverFor(channel, jwkThumbprint),
			...verifierIdOf(clientId),
		},
	};
}

/**
 * What a credential selected for `descriptorId` must carry when that query is a
 * `zkp_req` one: the query, the verifier's metadata, and the seed the issuer
 * delivered with this credential. Nothing when the query is an ordinary one.
 *
 * The commitment is stored against `[doctype, ssc]`, and the doctype is the
 * query's own — the seed belongs to the attestation the verifier named, not to
 * whatever else the wallet holds.
 */
export function zkpSelectionFor({
	dcqlQuery,
	descriptorId,
	metadata,
	clientMetadata,
}: {
	dcqlQuery: unknown;
	descriptorId: string;
	metadata: readonly { type: string; value: unknown }[] | undefined;
	clientMetadata: unknown;
}): { zkpReq: ZkpQueryFacts; zkpSeed?: Uint8Array } | Record<string, never> {
	const entry = zkpReqQueriesOf(dcqlQuery).find((q) => q.queryId === descriptorId);
	if (!entry) return {};

	const doctype = doctypeOf(entry.query);
	const zkpSeed = doctype
		? secretSeedOf(metadata, [doctype, SEED_COMMITMENT_ELEMENT])
		: undefined;

	return {
		zkpReq: { query: entry.query, clientMetadata: clientMetadata ?? null },
		...(zkpSeed ? { zkpSeed } : {}),
	};
}

/**
 * `meta.doctype_value` of a query over an mdoc source format, which is the only
 * shape nym_auth has today. Without a doctype there is no path to look a seed
 * up under.
 */
function doctypeOf(query: Record<string, unknown>): string | undefined {
	const meta = query.meta;
	if (!meta || typeof meta !== 'object') return undefined;
	const doctype = (meta as { doctype_value?: unknown }).doctype_value;
	return typeof doctype === 'string' && doctype !== '' ? doctype : undefined;
}
