import { BACKEND_URL } from '@/config';
import type {
	HttpClient,
	HttpClientRequestOptions,
	HttpMethod,
} from '@sirosfoundation/http-client';
import { joinUrl } from '@/lib/utils/url';
import { fromBase64 } from '../utils';
import { PrivateDataNetworkError } from './resources';

export type PrivateDataApiClientOptions = {
	httpClient: HttpClient;
	getAuthToken: () => Promise<string>;
};

export class PrivateDataApiClient {
	#httpClient: HttpClient;
	#getAuthToken: () => Promise<string>;

	constructor({ httpClient, getAuthToken }: PrivateDataApiClientOptions) {
		this.#httpClient = httpClient;
		this.#getAuthToken = getAuthToken;
	}

	public async getChainSteps(): Promise<Uint8Array[]> {
		const { data } = await this.#request('GET', '/chain');
		if (!data || !Array.isArray(data)) throw new Error('Invalid chain steps');

		return data.map(fromBase64);
	}

	public async uploadChainStep(step: Uint8Array): Promise<void> {
		await this.#request('PUT', '/chain', step);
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

	async #request(method: HttpMethod, path: string, body?: any) {
		const fullUrl = joinUrl(BACKEND_URL, '/user/session/private-data/', path);
		const token = await this.#getAuthToken();
		const headers = {
			Authorization: `Bearer ${token}`,
			// Accept: 'application/cbor',
			'Content-Type': 'application/cbor',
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
			} catch (err) {
				throw new PrivateDataNetworkError(`${method} ${path} failed`, { cause: err });
			}
		})();

		if (res.status < 200 || res.status >= 300) {
			throw new Error(`${method} ${path} failed: ${res.status}`, {
				cause: res.data,
			});
		}

		return res;
	}
}
