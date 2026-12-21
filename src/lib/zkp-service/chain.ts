/**
 * The presenter's chain, in two halves.
 *
 * It is split where the device key is: `prepare` and `dataToSign` run first,
 * the key's owner signs, and `job → prove → assemble` finishes. Every host
 * runs the same two halves — the in-page one back to back, the worker one
 * across two messages — so the order lives here and not in each host.
 */

import type {
	PreparedPresenter,
	Provers,
	ZkpPresenterModule,
} from './presenterModule';
import type { Circuit, ZkpPresentationRequest, ZkpPresentationResult } from './types';

/** The first half's state: what the second half needs to carry on. */
export interface PreparedPresentation {
	prepared: PreparedPresenter;
	dataToSign: Uint8Array;
	circuit?: Circuit;
}

/**
 * Prepares the answer and returns the bytes the device key must sign.
 *
 * The presenter wants its JSON inputs as text, so the query and the metadata
 * are stringified here rather than at every call site.
 */
export function preparePresentation(
	module: ZkpPresenterModule,
	request: ZkpPresentationRequest,
): PreparedPresentation {
	const prepared = module.ZkpPresenter.prepare({
		...(request.system === undefined ? {} : { system: request.system }),
		...(request.rulebook === undefined ? {} : { rulebook: request.rulebook }),
		query: JSON.stringify(request.query),
		clientMetadata: JSON.stringify(request.clientMetadata),
		credential: request.credential,
		seed: request.seed,
		handover: request.handover,
		verifierIdForm: request.verifierIdForm,
		verifierId: request.verifierId,
	});

	try {
		return { prepared, dataToSign: prepared.dataToSign() };
	} catch (error) {
		prepared.free?.();
		throw error;
	}
}

/**
 * Finishes the answer: the signed statement becomes a job, the provers prove
 * it, and the presenter assembles the presentation.
 */
export function completePresentation(
	provers: Provers,
	{ prepared }: PreparedPresentation,
	deviceSignature: Uint8Array,
): ZkpPresentationResult {
	const job = prepared.job(deviceSignature);
	try {
		const output = provers.prove(job);
		try {
			const presentation = prepared.assemble(output);
			const pseudonym = output.pseudonym();
			return pseudonym?.length ? { presentation, pseudonym } : { presentation };
		} finally {
			output.free?.();
		}
	} finally {
		job.free?.();
	}
}
