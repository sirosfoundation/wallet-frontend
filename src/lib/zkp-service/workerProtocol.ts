/**
 * The messages the ZKP worker answers.
 *
 * The chain is split across two messages because the device key lives on the
 * main thread: `begin` returns the bytes to sign and keeps the prepared state
 * under a session id, `finish` hands back the signature. The worker is
 * therefore stateful between the two, and a session is dropped as soon as it
 * finishes or fails.
 */

import type { Circuit, ZkpArtifactSource, ZkpPresentationRequest, ZkpRefusal } from './types';

/** A request whose binary members survive `postMessage` unchanged. */
export type TransferableRequest = ZkpPresentationRequest;

/** The module's exports that need neither state nor artifacts. */
export type StatelessExport =
	| 'reviewZkpReqRequest'
	| 'seedCommits'
	| 'credentialUsable'
	| 'vpTokenJson';

export type ZkpWorkerMessage =
	| { id: number; type: 'load'; moduleUrl: string; source: ZkpArtifactSource }
	| { id: number; type: 'call'; moduleUrl: string; fn: StatelessExport; args: unknown[] }
	| { id: number; type: 'systems' }
	| { id: number; type: 'begin'; moduleUrl: string; request: TransferableRequest; external: boolean }
	| { id: number; type: 'supply'; session: number; bytes: Uint8Array }
	| { id: number; type: 'cancel'; session: number }
	| { id: number; type: 'finish'; session: number; signature: Uint8Array };

export type ZkpWorkerResponse =
	| { id: number; result: unknown }
	| { id: number; error: string | ZkpRefusal };

/** What `begin` answers. */
export interface BeginResult {
	session: number;
	circuit?: Circuit;
	dataToSign: Uint8Array;
}

/** What `finish` answers. */
export interface FinishResult {
	presentation: Uint8Array;
	pseudonym?: Uint8Array;
}

/**
 * One message without its correlation id — the shape a caller builds before
 * the host stamps one on.
 *
 * `Omit` over a union keeps only the members every variant shares, which would
 * lose `moduleUrl` and `session`; the conditional distributes over the union
 * instead, so each variant keeps its own members.
 */
export type ZkpWorkerRequest = ZkpWorkerMessage extends infer M
	? M extends { id: number }
		? Omit<M, 'id'>
		: never
	: never;
