import { JWK } from "jose";
import { base58btc } from 'multiformats/bases/base58';
import { varint } from 'multiformats';
import * as KeyDidResolver from 'key-did-resolver';
import { Resolver } from 'did-resolver';
import * as didUtil from "@cef-ebsi/key-did-resolver/dist/util.js";
import type { DidKeyVersion } from '@/config';

const didResolver = new Resolver(KeyDidResolver.getResolver());

export async function createDidFromJwk(
	publicKeyJwk: JWK,
	didKeyVersion: DidKeyVersion,
): Promise<string> {
	const { kty, crv, x, y } = publicKeyJwk;
	const publicKey = await crypto.subtle.importKey(
		'jwk',
		{ kty, crv, x, y },
		{ name: 'ECDSA', namedCurve: 'P-256' },
		true,
		['verify'],
	);

	return createDid(publicKey, didKeyVersion);
}

async function createDid(
	publicKey: CryptoKey,
	didKeyVersion: DidKeyVersion,
): Promise<string> {
	if (didKeyVersion === "p256-pub") {
		const { didKeyString } = await createW3CDID(publicKey);
		return didKeyString;
	} else if (didKeyVersion === "jwk_jcs-pub") {
		const publicKeyJwk = await crypto.subtle.exportKey("jwk", publicKey);
		return didUtil.createDid(publicKeyJwk as JWK);
	}
}

async function createW3CDID(publicKey: CryptoKey): Promise<{ didKeyString: string }> {
	const rawPublicKey = new Uint8Array(await crypto.subtle.exportKey("raw", publicKey));
	const compressedPublicKeyBytes = await compressPublicKey(rawPublicKey);
	// Concatenate keyType and publicKey Uint8Arrays
	const multicodecPublicKey = new Uint8Array(2 + compressedPublicKeyBytes.length);
	varint.encodeTo(0x1200, multicodecPublicKey, 0);

	multicodecPublicKey.set(compressedPublicKeyBytes, 2);

	// Base58-btc encode the multicodec public key
	const base58EncodedPublicKey = base58btc.encode(multicodecPublicKey);

	// Construct the did:key string
	const didKeyString = `did:key:${base58EncodedPublicKey}`;

	const doc = await didResolver.resolve(didKeyString);
	if (doc.didDocument == null) {
		throw new Error("Failed to resolve the generated DID");
	}
	return { didKeyString };
}

async function compressPublicKey(uncompressedRawPublicKey: Uint8Array): Promise<Uint8Array> {
	// Check if the uncompressed public key has the correct length
	if (uncompressedRawPublicKey.length !== 65 || uncompressedRawPublicKey[0] !== 0x04) {
		throw new Error('Invalid uncompressed public key format');
	}

	// Get the x-coordinate
	const x = uncompressedRawPublicKey.subarray(1, 33) as any;
	const y = uncompressedRawPublicKey.subarray(33, 65) as any;
	// Determine the parity (odd or even) from the last byte
	const parity = y % 2 === 0 ? 0x02 : 0x03;

	// Create the compressed public key by concatenating the x-coordinate and the parity byte
	const compressedPublicKey = new Uint8Array([parity, ...x]);

	return compressedPublicKey;
}
