import { afterEach, expect, it, vi } from 'vitest';
import { toBase64Url } from '@/lib/utils';
import { init, initPrf, verifyPasskey } from '@/services/keystore';
import { walletAuthentication } from './authentication';

const presence = { flow_id: 'presentation', need: 'presence' } as const;

afterEach(() => { vi.unstubAllGlobals(); });

it('requires a fresh verified passkey that unwraps this wallet and reports only possession', async () => {
	const random = () => crypto.getRandomValues(new Uint8Array(32));
	const id = random();
	let output = random();
	const passkey = {
		id: toBase64Url(id),
		rawId: id.buffer,
		getClientExtensionResults: () => ({ prf: { results: { first: output.buffer } } }),
		response: { getTransports: () => [] },
	} as unknown as PublicKeyCredential;
	const { keyInfo, mainKey } = await initPrf(passkey, random(), async () => false);
	const { privateData } = await init(mainKey, keyInfo);
	const get = vi.fn(async () => passkey);
	vi.stubGlobal('navigator', { credentials: { get } });
	const { signal } = new AbortController();
	const authenticate = walletAuthentication(() => ({
		getWalletSession: () => 1,
		getUserHandleB64u: () => 'alice',
		verifyPasskey: signal => verifyPasskey(privateData, signal),
	}));
	await expect(authenticate({ ...presence, need: 'strong' }, signal)).rejects.toMatchObject({ declined: true });
	expect(get).not.toHaveBeenCalled();
	await expect(authenticate(presence, signal)).resolves.toMatchObject({
		factors: [{ category: 'possession', holder: 'software' }],
	});
	expect(get).toHaveBeenCalledWith(expect.objectContaining({
		signal, publicKey: expect.objectContaining({ userVerification: 'required' }),
	}));
	output = random();
	await expect(authenticate(presence, signal)).rejects.toMatchObject({ declined: true });
});

it.each(['account switch', 'lock', 'cancel', 'unlock again'])('rejects late success after %s', async event => {
	let user = 'alice';
	let epoch = 1;
	const abort = new AbortController();
	const authenticate = walletAuthentication(() => ({
		getWalletSession: () => user ? epoch : null,
		getUserHandleB64u: () => user,
		verifyPasskey: async () => {
			if (event === 'cancel') abort.abort();
			else if (event === 'unlock again') epoch++;
			else user = event === 'lock' ? '' : 'bob';
		},
	}));
	await expect(authenticate(presence, abort.signal)).rejects.toMatchObject({ declined: true });
});

it('uses fresh host evidence for strong authentication and never retries a refusal with a passkey', async () => {
	const { signal } = new AbortController();
	let account = 'alice';
	const verifyPasskey = vi.fn();
	const evidence = {
		completed_at: Math.floor(Date.now() / 1000),
		factors: [{ category: 'knowledge', method: 'pin', length: 6 }, { category: 'possession', holder: 'software' }],
	};
	const host = vi.fn().mockResolvedValueOnce(evidence).mockResolvedValueOnce(null)
		.mockImplementationOnce(async () => { account = 'bob'; return evidence; });
	const authenticate = walletAuthentication(() => ({
		getWalletSession: () => 1, getUserHandleB64u: () => account, verifyPasskey,
	}), host);
	const request = { ...presence, need: 'strong' } as const;
	await expect(authenticate(request, signal)).resolves.toEqual(evidence);
	expect(host).toHaveBeenCalledWith({ need: 'strong', account: 'alice', signal });
	await expect(authenticate(presence, signal)).rejects.toMatchObject({ declined: true });
	await expect(authenticate(request, signal)).rejects.toMatchObject({ declined: true });
	expect(verifyPasskey).not.toHaveBeenCalled();
});
