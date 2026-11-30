import { BACKEND_URL } from '@/config';
import type {
	HttpClient,
	HttpClientRequestOptions,
} from '@sirosfoundation/http-client';
import { joinUrl } from '@/lib/utils/url';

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

	public async

	public async uploadPermit(permit: Uint8Array): Promise<void> {
		await this.#request('put', '/permits', permit);
	}

	async #request(method: 'get' | 'post' | 'put', path: string, body?: any) {
		const fullUrl = joinUrl(BACKEND_URL, '/user/session/private-data/', path);
		const token = await this.#getAuthToken();
		const headers = {
			Authorization: `Bearer ${token}`,
			// Accept: 'application/cbor',
			'Content-Type': 'application/cbor',
		};
		const options: HttpClientRequestOptions = {};

		const res = await (async () => {
			switch (method) {
				case 'get':
					return await this.#httpClient.get(fullUrl, headers, options);
				case 'post':
					return await this.#httpClient.post(fullUrl, body, headers, options);
				case 'put':
					return await this.#httpClient.put(fullUrl, body, headers, options);
			}
		})();

		if (res.status < 200 || res.status >= 300) {
			throw new Error(`${method.toUpperCase()} ${path} failed: ${res.status}`, {
				cause: res.data,
			});
		}

		return res;
	}
}
