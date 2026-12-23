import axios, { AxiosResponse } from 'axios';
import { jsonStringifyTaggedBinary, transformTaggedResponse } from '@/lib/utils';
import {
	LoginBeginResponse,
	LoginBeginResponseSchema,
	LoginFinishResponse,
	LoginFinishResponseSchema,
	RegisterBeginResponse,
	RegisterBeginResponseSchema,
	RegisterFinishResponse,
	RegisterFinishResponseSchema,
} from './resources';
import { TokenResponse, TokenResponseSchema } from '../resources';

export type AuthServerClientOptions = {
	baseUrl: string;
};

/**
 * The account's first trusted passkey chain step, and the records of the
 * passkeys it lists.
 */
export type FirstChainStep = {
	step: Uint8Array;
	passkeyRecords: Uint8Array[];
};

export class AuthServerClient {
	readonly #baseUrl: string;

	readonly #pendingTokenRequests = new Map<string, Promise<TokenResponse>>();

	readonly #endpointLoginBegin = '/auth/passkey/login/begin';
	readonly #endpointLoginFinish = '/auth/passkey/login/finish';
	readonly #endpointRegisterBegin = '/auth/passkey/register/begin';
	readonly #endpointRegisterFinish = '/auth/passkey/register/finish';
	readonly #endpointToken = '/auth/token';
	readonly #endpointSession = '/auth/session';

	constructor({ baseUrl }: AuthServerClientOptions) {
		this.#baseUrl = baseUrl;
	}

	async loginBegin(
		tenantId: string,
		oidcIdToken?: string,
	): Promise<LoginBeginResponse> {
		const headers: Record<string, string> = {
			'X-Token-Mode': 'session',
			'X-Tenant-ID': tenantId,
		};
		if (oidcIdToken) {
			headers['Authorization'] = `Bearer ${oidcIdToken}`;
		}

		const res = await this.#post(
			this.#endpointLoginBegin,
			{},
			headers,
		);

		const { success, data } = LoginBeginResponseSchema.safeParse(res.data);
		if (!success) {
			throw new Error('Invalid login begin response');
		}

		return data;
	}

	async loginFinish(
		challengeId: string,
		credential: PublicKeyCredential,
		tenantId: string,
		oidcIdToken?: string,
	): Promise<LoginFinishResponse> {
		const headers: Record<string, string> = {
			'X-Token-Mode': 'session',
			'X-Tenant-ID': tenantId,
		};
		if (oidcIdToken) {
			headers['Authorization'] = `Bearer ${oidcIdToken}`;
		}

		const response = credential.response as AuthenticatorAssertionResponse;

		const res = await this.#post(
			this.#endpointLoginFinish,
			{
				challengeId,
				credential: {
					type: credential.type,
					id: credential.id,
					rawId: credential.rawId,
					response: {
						authenticatorData: response.authenticatorData,
						clientDataJSON: response.clientDataJSON,
						signature: response.signature,
						userHandle: response.userHandle,
					},
					authenticatorAttachment: credential.authenticatorAttachment,
					clientExtensionResults: credential.getClientExtensionResults(),
				},
			},
			headers,
		);

		const { success, data } = LoginFinishResponseSchema.safeParse(res.data);
		if (!success) {
			throw new Error('Invalid login finish response');
		}

		return data;
	}

	async registerBegin(
		tenantId: string,
		inviteCode?: string,
		oidcIdToken?: string,
	): Promise<RegisterBeginResponse> {
		const headers: Record<string, string> = {
			'X-Token-Mode': 'session',
			'X-Tenant-ID': tenantId,
		};
		if (oidcIdToken) {
			headers['Authorization'] = `Bearer ${oidcIdToken}`;
		}

		const res = await this.#post(
			this.#endpointRegisterBegin,
			{ tenantId, inviteCode },
			headers,
		);

		const { success, data } = RegisterBeginResponseSchema.safeParse(res.data);
		if (!success) {
			throw new Error('Invalid register begin response');
		}

		return data;
	}

	async registerFinish(
		challengeId: string,
		credential: PublicKeyCredential,
		displayName: string,
		privateData: unknown,
		firstChainStep: FirstChainStep | undefined,
		tenantId: string,
		oidcIdToken?: string,
	): Promise<RegisterFinishResponse> {
		const headers: Record<string, string> = {
			'X-Token-Mode': 'session',
			'X-Tenant-ID': tenantId,
		};
		if (oidcIdToken) {
			headers['Authorization'] = `Bearer ${oidcIdToken}`;
		}

		const response = credential.response as AuthenticatorAttestationResponse;

		const res = await this.#post(
			this.#endpointRegisterFinish,
			{
				challengeId,
				displayName,
				privateData,
				trustedPasskeyChainStep: firstChainStep?.step,
				trustedPasskeyChainPasskeyRecords: firstChainStep?.passkeyRecords,
				credential: {
					type: credential.type,
					id: credential.id,
					rawId: credential.rawId,
					response: {
						attestationObject: response.attestationObject,
						clientDataJSON: response.clientDataJSON,
					},
					authenticatorAttachment: credential.authenticatorAttachment,
					clientExtensionResults: credential.getClientExtensionResults(),
				},
			},
			headers,
		);

		const { success, data } = RegisterFinishResponseSchema.safeParse(res.data);
		if (!success) {
			throw new Error('Invalid register finish response');
		}

		return data;
	}

	async requestAccessToken(aud: string, tenantId: string, tac?: string, anonymous?: boolean): Promise<TokenResponse> {
		const key = `${tenantId}::${aud}::${tac ?? ''}::${anonymous ?? false}`;
		if (this.#pendingTokenRequests.has(key)) {
			return this.#pendingTokenRequests.get(key)!;
		}

		const request = (async () => {
			const res = await this.#post(
				this.#endpointToken,
				{
					aud,
					tac,
					tenant_id: tenantId,
					anonymous,
				},
				{
					'X-Token-Mode': 'session',
					'X-Tenant-ID': tenantId,
				},
			);

			const { success, data } = TokenResponseSchema.safeParse(res.data);
			if (!success) {
				throw new Error('Invalid token endpoint response');
			}

			return data;
		})();

		this.#pendingTokenRequests.set(key, request);
		try {
			return await request;
		} finally {
			this.#pendingTokenRequests.delete(key);
		}
	}

	async logout(tenantId: string): Promise<void> {
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), 5000);
		try {
			await this.#delete(this.#endpointSession, {
				'X-Token-Mode': 'session',
				'X-Tenant-ID': tenantId,
			}, controller.signal);
		} finally {
			clearTimeout(timeout);
		}
	}

	async #post(
		path: string,
		body: object,
		headers: Record<string, string> = {},
	): Promise<AxiosResponse> {
		return this.#request('POST', path, headers, body);
	}

	async #delete(
		path: string,
		headers: Record<string, string> = {},
		signal?: AbortSignal,
	): Promise<AxiosResponse> {
		return this.#request('DELETE', path, headers, undefined, signal);
	}

	async #request(
		method: 'GET' | 'POST' | 'DELETE',
		path: string,
		headers: Record<string, string>,
		body?: object,
		signal?: AbortSignal,
	): Promise<AxiosResponse> {
		return axios.request({
			method,
			url: this.#url(path),
			headers: { 'Content-Type': 'application/json', ...headers },
			withCredentials: true,
			data: body,
			signal,
			transformRequest: (data) => jsonStringifyTaggedBinary(data),
			transformResponse: transformTaggedResponse,
		});
	}

	#url(path: string): string {
		return new URL(path, this.#baseUrl).toString();
	}
}
