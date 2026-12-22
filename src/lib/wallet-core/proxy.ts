// Copyright 2026 SIROS Foundation. BSD 2-Clause License.
import type { EngineHttpRequest } from '@sirosfoundation/siros-wallet-core';
import { z } from 'zod';

const envelope = z.object({
	status: z.number().int().min(200).max(599),
	headers: z.record(z.string(), z.string()),
	data: z.unknown().optional(),
});
const protocolHeaders = new Set([
	'accept', 'content-type', 'authorization', 'dpop', 'oauth-client-attestation', 'oauth-client-attestation-pop',
]);
const replyHeaders = ['Content-Type', 'DPoP-Nonce', 'WWW-Authenticate', 'Retry-After', 'OAuth-Client-Attestation-Challenge'];
const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function proxySupportsBody(request: EngineHttpRequest, headers: Headers) {
	const mime = headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
	return !request.body.length || mime === 'application/x-www-form-urlencoded' || mime === 'application/json';
}

/** The backend accepts text in data. Never coerce binary submissions into a string. */
export function proxyRequest(request: EngineHttpRequest, headers: Headers) {
	for (const name of headers.keys()) {
		if (!protocolHeaders.has(name)) throw new Error('Unsupported wallet proxy header');
	}
	if (!proxySupportsBody(request, headers)) {
		throw new Error('The wallet proxy does not support binary submissions');
	}
	return {
		url: request.url, method: request.method, headers: Object.fromEntries(headers),
		data: request.body.length ? text.decode(new Uint8Array(request.body)) : undefined,
	};
}

type HttpReply = { status: number; headers: Headers; body: Uint8Array };

/** Most replies are JSON envelopes. The Go handler sends image bytes directly. */
export function proxyResponse(request: EngineHttpRequest, outer: HttpReply): HttpReply {
	const invalid = new Error('Invalid wallet proxy response');
	let reply: HttpReply;
	if (request.purpose === 'Logo' && outer.headers.get('Content-Type')?.toLowerCase().startsWith('image/')) {
		reply = outer;
	} else {
		if (outer.status !== 200) throw new Error('Wallet proxy request failed');
		let raw: unknown;
		try {
			raw = JSON.parse(text.decode(outer.body));
		} catch {
			throw invalid;
		}
		const parsed = envelope.safeParse(raw);
		if (!parsed.success) throw invalid;
		const { status, headers, data } = parsed.data;
		const fields = new Headers(headers);
		// Binary image formats cannot survive the backend's text conversion.
		const mime = fields.get('Content-Type')?.split(';')[0].trim().toLowerCase();
		if (mime === 'application/octet-stream' || (request.purpose === 'Logo' && mime !== 'image/svg+xml')) throw invalid;
		const value = typeof data === 'string' ? data : JSON.stringify(data);
		reply = { status, headers: fields, body: new TextEncoder().encode(value) };
	}
	if (reply.body.byteLength > request.max_response_bytes) throw new Error('Wallet response exceeds the declared limit');
	const headers = new Headers();
	for (const name of replyHeaders) {
		const value = reply.headers.get(name);
		if (value !== null) headers.set(name, value);
	}
	return { ...reply, headers };
}
