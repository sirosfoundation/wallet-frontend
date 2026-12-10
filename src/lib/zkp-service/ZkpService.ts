/**
 * The ZKP service: one object the app asks for a `zkp_req` presentation.
 *
 * It owns the host (a worker where there is one), loads the artifacts once,
 * and routes every question to the same presenter module — the reading of a
 * request, the receipt-time seed check, the proof. One module, one
 * implementation of the protocol, and the wallet does not keep a second copy
 * of any rule.
 */

import { logger } from '@/logger';
import type {
	DeviceSigner,
	ZkpArtifactSource,
	ZkpHost,
	ZkpPresentationRequest,
	ZkpPresentationResult,
} from './types';

export interface ZkpServiceOptions {
	host: ZkpHost;
	/** Where the circuit artifacts are served. */
	artifacts: ZkpArtifactSource;
}

export class ZkpService {
	readonly #host: ZkpHost;
	readonly #artifacts: ZkpArtifactSource;

	#loaded?: Promise<string[]>;

	constructor({ host, artifacts }: ZkpServiceOptions) {
		this.#host = host;
		this.#artifacts = artifacts;
	}

	/** The host's name, for a log line that says where the work went. */
	get hostName(): string {
		return this.#host.name;
	}

	/**
	 * The systems this wallet can prove with: the artifacts it loaded, which it
	 * loads on the first ask and keeps.
	 */
	systems(): Promise<string[]> {
		this.#loaded ??= this.#host
			.load(this.#artifacts)
			.then((systems) => {
				logger.info(`[zkp] ${this.#host.name} host loaded systems: ${systems.join(', ')}`);
				return systems;
			})
			.catch((error) => {
				// Keeping a rejected promise would make the first failure
				// permanent; a later ask may come after the artifact deployed.
				this.#loaded = undefined;
				throw error;
			});
		return this.#loaded;
	}

	/**
	 * Answers one `zkp_req` query. `sign` is asked for the device signature
	 * between the presenter's two halves, and the key never reaches the
	 * service.
	 */
	async present(
		request: ZkpPresentationRequest,
		sign: DeviceSigner,
	): Promise<ZkpPresentationResult> {
		await this.systems();
		return this.#host.present(request, sign);
	}

	/**
	 * The verdict on a request: the options it offers, or the first rule it
	 * breaks. This is the same reading the proof itself runs, which is why a
	 * matcher asks it here rather than re-implementing `zkp_req`.
	 */
	review(query: unknown, clientMetadata: unknown): Promise<unknown> {
		return this.#host.call('reviewZkpReqRequest', [query, clientMetadata]);
	}

	/**
	 * Whether a delivered seed commits to the credential's own commitment —
	 * the receipt-time check. `null` means the module could not judge, which
	 * the caller reads as "store it as delivered" (the engine's rule).
	 */
	seedCommits(
		credential: string,
		seed: Uint8Array,
	): Promise<{ commits: boolean } | null> {
		return this.#host.call('seedCommits', [credential, seed]);
	}

	/** Whether a stored credential can present at all (form, signature, validity). */
	credentialUsable(
		credential: string,
	): Promise<{ usable: boolean; code: string } | null> {
		return this.#host.call('credentialUsable', [credential]);
	}

	/** The `vp_token` for the answered queries. */
	vpTokenJson(entries: unknown): Promise<string> {
		return this.#host.call('vpTokenJson', [entries]);
	}

	dispose(): void {
		this.#host.dispose();
		this.#loaded = undefined;
	}
}
