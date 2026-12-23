import { BACKEND_URL } from '@/config';
import { isAxiosError } from 'axios';
import type {
	HttpClient,
	HttpClientRequestOptions,
	HttpMethod,
} from '@sirosfoundation/http-client';
import { joinUrl } from '@/lib/utils/url';
import { err, ok, type Result } from '@sirosfoundation/result';
import { fromBase64, fromBase64Url, toBase64 } from '../utils';
import {
	PrivateDataError,
	PrivateDataNetworkError,
	ServerChainSchema,
	ServerPrivateDataSchema,
	type ChainData,
} from './resources';
import type { GetAuthToken, NewChainStep, ServerPrivateData } from './types';

export type PrivateDataApiClientOptions = {
	httpClient: HttpClient;
	getAuthToken: GetAuthToken;
};

export class PrivateDataApiClient {
	#httpClient: HttpClient;
	#getAuthToken: GetAuthToken;

	constructor({ httpClient, getAuthToken }: PrivateDataApiClientOptions) {
		this.#httpClient = httpClient;
		this.#getAuthToken = getAuthToken;
	}

	/**
	 * Recovers an ended login session, interactively if needed. Requests never
	 * do this themselves.
	 */
	public async recoverSession(): Promise<void> {
		await this.#getAuthToken({ recoverSession: true });
	}

	public async getChain(): Promise<ChainData> {
		const { data } = await this.#request('GET', '/chain');
		const parsed = ServerChainSchema.safeParse(data);
		if (!parsed.success) throw new Error('Invalid chain');

		return {
			steps: parsed.data.steps.map(fromBase64),
			passkeyRecords: parsed.data.passkey_records.map(fromBase64),
		};
	}

	public async uploadChainStep({
		step,
		passkeyRecords,
	}: NewChainStep): Promise<void> {
		const body = {
			step: toBase64(step),
			passkey_records: passkeyRecords.map(toBase64),
		};

		await this.#request('PUT', '/chain', body, {
			'Content-Type': 'application/json',
		});
	}

	public async getPermits(): Promise<Uint8Array[]> {
		const { data } = await this.#request('GET', '/permits');
		if (!data || !Array.isArray(data)) throw new Error('Invalid permits');

		return data.map(fromBase64);
	}

	public async uploadPermit(permit: Uint8Array): Promise<void> {
		await this.#request('PUT', '/permits', permit);
	}

	public async deletePermit(hash: string) {
		await this.#request('DELETE', `/permits/${hash}`);
	}

	// ===========================================================================
	// Old single-blob format
	// ===========================================================================

	/**
	 * Returns the server copy and its etag, or `null` if there is none yet.
	 *
	 * @todo Remove with the move to bundles and snapshots.
	 */
	public async getPrivateData(): Promise<ServerPrivateData | null> {
		const res = await this.#request('GET', '');
		const parsed = ServerPrivateDataSchema.safeParse(res.data);
		if (!parsed.success) throw new Error('Invalid private data');

		const tagged = parsed.data.privateData.$b64u;
		if (tagged === '') return null;

		const etag = etagOf(res.headers);
		if (!etag) throw new PrivateDataError('no_etag', 'No etag found in remote response');

		return {
			data: fromBase64Url(tagged),
			etag,
		};
	}

	/**
	 * Returns the new etag, or `conflict` when the server copy changed since
	 * `etag`, so that the caller can merge and try again.
	 *
	 * @todo Remove with the move to bundles and snapshots.
	 */
	public async updatePrivateData(
		data: Uint8Array,
		etag: string,
	): Promise<Result<string, 'conflict'>> {
		if (!etag) throw new PrivateDataError('no_etag', 'No etag');

		const headers: Record<string, string> = {
			'X-Private-Data-If-Match': etag,
		};

		const res = await this.#request('POST', '', data, headers, [412]);
		if (res.status === 412) return err('conflict');

		const newEtag = etagOf(res.headers);
		if (!newEtag) {
			throw new PrivateDataError('no_etag', 'No etag found in remote response');
		}

		return ok(newEtag);
	}

	async #request(
		method: HttpMethod,
		path: string,
		body?: any,
		extraHeaders: Record<string, string> = {},
		acceptedStatuses: number[] = [],
	) {
		const fullUrl = joinUrl(BACKEND_URL, '/user/session/private-data/', path);
		let token: string;
		try {
			token = await this.#getAuthToken({ recoverSession: false });
		} catch (error) {
			// Axios errors without a response never reached the server.
			if (isAxiosError(error) && !error.response) {
				throw new PrivateDataNetworkError(`${method} ${path}: no token`, { cause: error });
			}
			throw error;
		}
		const headers = {
			Authorization: `Bearer ${token}`,
			// Accept: 'application/cbor',
			'Content-Type': 'application/cbor',
			...extraHeaders,
		};
		const options: HttpClientRequestOptions = {};

		const res = await (async () => {
			try {
				switch (method) {
					case 'GET':
						return await this.#httpClient.get(fullUrl, headers, options);
					case 'POST':
						return await this.#httpClient.post(fullUrl, body, headers, options);
					case 'PUT':
						return await this.#httpClient.put(fullUrl, body, headers, options);
					case 'DELETE':
						return await this.#httpClient.delete(fullUrl, headers, options);
				}
			} catch (error) {
				throw new PrivateDataNetworkError(`${method} ${path} failed`, { cause: error });
			}
		})();

		if (isNoResponse(res)) {
			throw new PrivateDataNetworkError(`${method} ${path} failed`, {
				cause: res.data,
			});
		}

		if (acceptedStatuses.includes(res.status)) return res;

		if (res.status < 200 || res.status >= 300) {
			throw new Error(`${method} ${path} failed: ${res.status}`, {
				cause: res.data,
			});
		}

		return res;
	}
}

/**
 * The backend sends one etag per version of the server copy, which the
 * next upload must match.
 */
function etagOf(headers: Record<string, unknown> | undefined): string | null {
	const etag = headers?.['x-private-data-etag'];

	return typeof etag === 'string' ? etag : null;
}

/**
 * TODO: use a proper marker once http-client has one (status 0 or an error
 * field), since this breaks if that fallback changes.
 *
 * A 504 without headers is what http-client returns while it knows it is
 * offline.
 */
function isNoResponse(res: { status: number, headers?: Record<string, unknown> }): boolean {
	const noHeaders = Object.keys(res.headers ?? {}).length === 0;

	return (res.status === 500 || res.status === 504) && noHeaders;
}
