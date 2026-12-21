import { describe, expect, it } from 'vitest';
import { cborDecode } from '@auth0/mdl/lib/cbor';
import { base64url } from 'jose';
import {
	acceptedSystems,
	chooseSystem,
	handoverFor,
	verifierIdOf,
	zkpReqQueriesOf,
	zkpRequestFactsFor,
	zkpSelectionFor,
} from './zkp-req-facts';

const toB64u = (bytes: Uint8Array) => base64url.encode(bytes);

const LONGFELLOW = 'nym_auth-longfellow-mdoc-1';
const VEGA = 'nym_auth-vega-mdoc-1';

function clientMetadata(...systems: string[]) {
	return {
		vp_formats_supported: {
			zkp_req: {
				proof_backend_values: ['longfellow-libzk-v1'],
				system_id_values: systems,
			},
		},
	};
}

const channel = {
	kind: 'response_uri' as const,
	clientId: 'x509_san_dns:verifier.example',
	responseUri: 'https://verifier.example/response',
	nonce: 'n-1',
};

describe('zkpReqQueriesOf', () => {
	it('keeps the zkp_req queries and leaves the others', () => {
		const dcqlQuery = {
			credentials: [
				{ id: 'pid', format: 'dc+sd-jwt' },
				{ id: 'nym', format: 'zkp_req', meta: {} },
				{ id: 'age', format: 'zkp_req', meta: {} },
			],
		};

		expect(zkpReqQueriesOf(dcqlQuery).map((entry) => entry.queryId)).toEqual(['nym', 'age']);
	});

	it('has nothing to read from a query that asks for none', () => {
		expect(zkpReqQueriesOf({ credentials: [{ id: 'pid', format: 'mso_mdoc' }] })).toEqual([]);
		expect(zkpReqQueriesOf(undefined)).toEqual([]);
		expect(zkpReqQueriesOf({ credentials: 'x' })).toEqual([]);
	});

	// The response keys presentations by the query id, so an entry without a
	// usable one cannot be answered at all.
	it('skips an entry with no id', () => {
		expect(zkpReqQueriesOf({ credentials: [{ format: 'zkp_req' }, { id: '', format: 'zkp_req' }] })).toEqual([]);
	});
});

describe('acceptedSystems', () => {
	it('reads the verifier systems in its own order', () => {
		expect(acceptedSystems(clientMetadata(VEGA, LONGFELLOW))).toEqual([VEGA, LONGFELLOW]);
	});

	it('has none when the verifier named none', () => {
		expect(acceptedSystems({})).toEqual([]);
		expect(acceptedSystems(undefined)).toEqual([]);
		expect(acceptedSystems({ vp_formats_supported: { zkp_req: { system_id_values: 'x' } } })).toEqual([]);
	});
});

describe('chooseSystem', () => {
	// The preference is the verifier's to state, so its order wins over ours.
	it('takes the verifier order, not the wallet order', () => {
		expect(chooseSystem(clientMetadata(VEGA, LONGFELLOW), [LONGFELLOW, VEGA])).toBe(VEGA);
		expect(chooseSystem(clientMetadata(LONGFELLOW, VEGA), [VEGA, LONGFELLOW])).toBe(LONGFELLOW);
	});

	it('skips a system the wallet loaded no artifact for', () => {
		expect(chooseSystem(clientMetadata(VEGA, LONGFELLOW), [LONGFELLOW])).toBe(LONGFELLOW);
	});

	it('chooses none when the two sides share nothing', () => {
		expect(chooseSystem(clientMetadata(VEGA), [LONGFELLOW])).toBeUndefined();
		expect(chooseSystem(clientMetadata(), [LONGFELLOW])).toBeUndefined();
	});
});

describe('verifierIdOf', () => {
	it('reads the x509_san_dns form from its prefix', () => {
		expect(verifierIdOf('x509_san_dns:verifier.example')).toEqual({
			verifierIdForm: 'x509_san_dns',
			verifierId: 'x509_san_dns:verifier.example',
		});
	});

	it('states anything else as a semantic identifier', () => {
		expect(verifierIdOf('https://verifier.example')).toEqual({
			verifierIdForm: 'semantic',
			verifierId: 'https://verifier.example',
		});
	});
});

describe('handoverFor', () => {
	/** The handover is a CBOR array whose first element names which one it is. */
	function nameOf(handover: Uint8Array): unknown {
		const decoded = cborDecode(handover);
		return Array.isArray(decoded) ? decoded[0] : decoded;
	}

	it('builds the OID4VP handover for a response_uri channel', async () => {
		const handover = await handoverFor(channel);

		expect(handover).toBeInstanceOf(Uint8Array);
		expect(nameOf(handover)).toBe('OpenID4VPHandover');
	});

	it('builds the DC API handover for an origin channel', async () => {
		const handover = await handoverFor({
			kind: 'dc_api',
			clientId: channel.clientId,
			origin: 'https://verifier.example',
			nonce: 'n-1',
		});

		expect(nameOf(handover)).toBe('OpenID4VPDCAPIHandover');
	});

	// The thumbprint binds the response-encryption key into the session, so a
	// handover built with one must not equal a handover built without.
	it('binds the verifier key thumbprint when there is one', async () => {
		const withKey = await handoverFor(channel, 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
		const withoutKey = await handoverFor(channel);

		expect(withKey).not.toEqual(withoutKey);
	});

	it('is the same handover for the same session', async () => {
		expect(await handoverFor(channel)).toEqual(await handoverFor(channel));
	});
});

describe('zkpRequestFactsFor', () => {
	const query = { id: 'nym', format: 'zkp_req', meta: {}, _req: [{ fn_id: 'pseudonym' }] };

	it('gathers what the presenter takes as its inputs', async () => {
		const answer = await zkpRequestFactsFor({
			query,
			clientMetadata: clientMetadata(LONGFELLOW),
			channel,
			jwkThumbprint: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
			loaded: [LONGFELLOW],
		});

		expect(answer).toMatchObject({
			facts: {
				system: LONGFELLOW,
				query,
				verifierIdForm: 'x509_san_dns',
				verifierId: 'x509_san_dns:verifier.example',
			},
		});
		expect('facts' in answer && answer.facts.handover).toBeInstanceOf(Uint8Array);
	});

	// Nothing the wallet holds circuits for: that is vp_formats_not_supported,
	// and it is answered here rather than inside the proof.
	it('refuses when no system is usable', async () => {
		expect(
			await zkpRequestFactsFor({
				query,
				clientMetadata: clientMetadata(VEGA),
				channel,
				loaded: [LONGFELLOW],
			}),
		).toEqual({ refusal: 'no_usable_system' });
	});

	it('leaves the choice among compatible pinned systems to the Rust presenter', async () => {
		const systems = ['urn:circuits:sha256:fixed', 'urn:circuits:sha256:item'];
		const answer = await zkpRequestFactsFor({ query, clientMetadata: clientMetadata(...systems), channel, loaded: systems });
		expect(answer).toHaveProperty('facts');
		expect('facts' in answer && answer.facts).not.toHaveProperty('system');
	});

	it('keeps the signed verifier identity separate from the DC API origin', async () => {
		const answer = await zkpRequestFactsFor({
			query,
			clientMetadata: clientMetadata(LONGFELLOW),
			channel: { kind: 'dc_api', clientId: channel.clientId, origin: 'https://wallet-request.example', nonce: 'n-1' },
			loaded: [LONGFELLOW],
		});

		expect(answer).toMatchObject({
			facts: { verifierIdForm: 'x509_san_dns', verifierId: channel.clientId },
		});
	});
});

describe('zkpSelectionFor', () => {
	const DOCTYPE = 'eu.europa.ec.eudi.nym_auth.1';
	const SEED = new Uint8Array(16).fill(7);
	const metadata = [
		{
			type: 'hash_commitment',
			value: {
				alg: 'sha-256',
				path: [DOCTYPE, 'ssc'],
				opening: 'ABEiM0RVZneImaq7zN3u_w',
			},
		},
	];
	const dcqlQuery = {
		credentials: [
			{ id: 'pid', format: 'dc+sd-jwt' },
			{
				id: 'nym',
				format: 'zkp_req',
				meta: { source_format: 'mso_mdoc', doctype_value: DOCTYPE },
			},
		],
	};

	it('carries the query, the metadata and the seed for a zkp_req query', () => {
		const selection = zkpSelectionFor({
			dcqlQuery,
			descriptorId: 'nym',
			metadata: [
				{ type: 'hash_commitment', value: { alg: 'sha-256', path: [DOCTYPE, 'ssc'], opening: toB64u(SEED) } },
			],
			clientMetadata: clientMetadata(LONGFELLOW),
		});

		expect(selection).toEqual({
			zkpReq: {
				query: dcqlQuery.credentials[1],
				clientMetadata: clientMetadata(LONGFELLOW),
			},
			zkpSeed: SEED,
		});
	});

	it('carries nothing for an ordinary query', () => {
		expect(
			zkpSelectionFor({
				dcqlQuery,
				descriptorId: 'pid',
				metadata,
				clientMetadata: clientMetadata(LONGFELLOW),
			}),
		).toEqual({});
	});

	// The attestation can still be selected; it just cannot prove, and the
	// signer refuses with a reason the user can act on.
	it('carries the query without a seed when the record has none', () => {
		const selection = zkpSelectionFor({
			dcqlQuery,
			descriptorId: 'nym',
			metadata: [],
			clientMetadata: clientMetadata(LONGFELLOW),
		});

		expect(selection).toEqual({
			zkpReq: { query: dcqlQuery.credentials[1], clientMetadata: clientMetadata(LONGFELLOW) },
		});
	});

	// The seed belongs to the attestation the verifier named: a commitment
	// stored under another doctype is another credential's.
	it('does not take a seed stored under a different doctype', () => {
		const selection = zkpSelectionFor({
			dcqlQuery,
			descriptorId: 'nym',
			metadata: [
				{
					type: 'hash_commitment',
					value: { alg: 'sha-256', path: ['org.iso.18013.5.1.mDL', 'ssc'], opening: toB64u(SEED) },
				},
			],
			clientMetadata: clientMetadata(LONGFELLOW),
		});

		expect(selection).not.toHaveProperty('zkpSeed');
	});

	it('carries no seed for a query with no doctype to look one up under', () => {
		const selection = zkpSelectionFor({
			dcqlQuery: { credentials: [{ id: 'nym', format: 'zkp_req', meta: { source_format: 'dc+sd-jwt' } }] },
			descriptorId: 'nym',
			metadata,
			clientMetadata: clientMetadata(LONGFELLOW),
		});

		expect(selection).not.toHaveProperty('zkpSeed');
	});

	// A request with no client_metadata is a request the presenter will refuse
	// (Section 1.2 needs both lists), and it should refuse it rather than be
	// handed `undefined` and guess.
	it('states a missing client_metadata as null', () => {
		expect(
			zkpSelectionFor({ dcqlQuery, descriptorId: 'nym', metadata, clientMetadata: undefined }),
		).toMatchObject({ zkpReq: { clientMetadata: null } });
	});
});
