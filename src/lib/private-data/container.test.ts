import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	addAlterSettingsEvent,
	addNewPresentationEvent,
	CurrentSchema,
} from '@/services/WalletStateSchema';
import { UnsupportedSchemaVersionError } from '@/services/WalletStateSchemaCommon';
import {
	decryptContainer,
	encryptContainer,
	openContainers,
} from './container';
import type { LocalData } from './resources';

const USER_ID = 'user-1';

const v4Credential = {
	credentialId: 1,
	format: "dc+sd-jwt",
	data: "<credential>",
	kid: "kid-1",
	instanceId: 0,
	batchId: 1,
	credentialIssuerIdentifier: "https://issuer.example.com",
	credentialConfigurationId: "config-1",
};

let nextEventId = 1;

describe('openContainers', () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(0);
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('uploads an unsynced event that sorts before the newest server event', async () => {
		const base = initialEvents();

		vi.setSystemTime(100_000);
		const unsyncedEvents = await addNewPresentationEvent(
			base, 1, 'vp', [1], 100, 'https://verifier.example',
		);

		vi.setSystemTime(200_000);
		const serverEvents = await addAlterSettingsEvent(base, {
			openidRefreshTokenMaxAgeInSeconds: '5',
		});

		const local = await localData(serverEvents, false);
		local.unsynced = [
			await encryptContainer(USER_ID, unsyncedEvents, identity),
		];
		const opened = await open(serverEvents, Promise.resolve(local));

		expect(opened.pendingUpload).toBe(true);
	});

	it('keeps a pending change that leaves the events as they are', async () => {
		const events = await addAlterSettingsEvent(initialEvents(), {
			openidRefreshTokenMaxAgeInSeconds: '5',
		});

		const opened = await open(events, localData(events, true));

		expect(opened.pendingUpload).toBe(true);
	});

	it('uploads nothing when the local copy matches the server copy', async () => {
		const events = await addAlterSettingsEvent(initialEvents(), {
			openidRefreshTokenMaxAgeInSeconds: '5',
		});

		const opened = await open(events, localData(events, false));

		expect(opened.pendingUpload).toBe(false);
	});
});

describe("decryptContainer with schema version 4 data", () => {
	describe("refuses data it does not support, before anything else touches it", () => {
		it.each([5, 0, -1, 4.5, "4", null])("refuses state version %s", async (schemaVersion) => {
			await expect(roundTrip(walletContainer({ schemaVersion }))).rejects.toBeInstanceOf(UnsupportedSchemaVersionError);
		});

		it.each([5, 0, -1, 3.5, "4", null])("refuses event version %s", async (schemaVersion) => {
			const settings = { openidRefreshTokenMaxAgeInSeconds: "5" };
			const events = [walletEvent("alter_settings", { settings, schemaVersion })];
			await expect(roundTrip(walletContainer({}, events))).rejects.toBeInstanceOf(UnsupportedSchemaVersionError);
		});

		it("refuses an event without a version", async () => {
			const { schemaVersion: _schemaVersion, ...unversioned } = walletEvent("alter_settings", {
				settings: { openidRefreshTokenMaxAgeInSeconds: "5" },
			});
			await expect(roundTrip(walletContainer({}, [unversioned]))).rejects.toBeInstanceOf(UnsupportedSchemaVersionError);
		});

		it("refuses an unknown event type", async () => {
			await expect(roundTrip(walletContainer({}, [walletEvent("something_new")]))).rejects.toBeInstanceOf(UnsupportedSchemaVersionError);
		});

		it.each([1, 2])("refuses set_extension stamped %s", async (schemaVersion) => {
			const events = [walletEvent("set_extension", { namespace: "ns", key: "k", value: "v", schemaVersion })];
			await expect(roundTrip(walletContainer({}, events))).rejects.toBeInstanceOf(UnsupportedSchemaVersionError);
		});
	});

	describe("version 3 data", () => {
		it("stamps the state as 4 and leaves existing events alone", async () => {
			const settings = { openidRefreshTokenMaxAgeInSeconds: "3600" };
			const opened = await roundTrip(walletContainer({ schemaVersion: 3 }, [walletEvent("alter_settings", { settings, schemaVersion: 3 })]));
			expect(opened.S.schemaVersion).toBe(4);
			expect(opened.events[0].schemaVersion).toBe(3);
		});

		it("keeps metadata, extensions and unknown members written under version 3", async () => {
			const S = {
				schemaVersion: 3,
				credentials: [{ ...v4Credential, metadata: [{ type: "org.siros.secret_seed", value: { ns: "00" } }] }],
				extensions: { "org.siros.wscd": { "kid-a1b2": "<opaque>" } },
				"x-unknown": { a: [1, null] },
			};
			const opened = await roundTrip(walletContainer(S));
			expect(opened.S).toEqual({ ...walletContainer(S).S, schemaVersion: 4 });
		});
	});

	describe("keeps what it does not understand", () => {
		it("keeps keypair entries it cannot parse", async () => {
			const keypairs = [
				{
					kid: "kp-a",
					keypair: { kid: "kp-a", did: "did:example:a", alg: "ES256", publicKey: {}, privateKey: {} },
					"x-unknown": 1,
				},
				{ id: "kp-legacy", did: "did:example:legacy" },
				"not-an-object",
				7,
				null,
			];
			const opened = await roundTrip(walletContainer({ keypairs }));
			expect(opened.S.keypairs).toEqual(keypairs);
		});

		it("keeps unknown members of the container", async () => {
			const opened = await roundTrip({ ...walletContainer(), "x-unknown": [{ a: 1 }] });
			expect(opened).toHaveProperty("x-unknown", [{ a: 1 }]);
		});
	});

	describe("empty metadata", () => {
		it.each([[[]], [null]])("drops metadata %j from the state on write", async (metadata) => {
			const opened = await roundTrip(walletContainer({ credentials: [{ ...v4Credential, metadata }] }));
			expect(opened.S.credentials[0]).not.toHaveProperty("metadata");
		});
	});
});

function initialEvents(): CurrentSchema.WalletStateContainer {
	return CurrentSchema.WalletStateOperations.initialWalletStateContainer();
}

async function open(
	serverEvents: CurrentSchema.WalletStateContainer,
	local: Promise<LocalData>,
) {
	return openContainers({
		userId: USER_ID,
		serverCopy: await encryptContainer(USER_ID, serverEvents, identity),
		local: await local,
		decrypt: identity,
		encryptForSession: identity,
	});
}

async function localData(
	events: CurrentSchema.WalletStateContainer,
	pendingUpload: boolean,
): Promise<LocalData> {
	return {
		container: await encryptContainer(USER_ID, events, identity),
		etag: '"etag"',
		pendingUpload,
		unsynced: [],
	};
}

async function identity(bytes: Uint8Array): Promise<Uint8Array> {
	return bytes;
}

function walletContainer(S: object = {}, events: object[] = []) {
	return {
		lastEventHash: "",
		events,
		S: {
			schemaVersion: 4,
			credentials: [],
			keypairs: [],
			presentations: [],
			credentialIssuanceSessions: [],
			settings: { openidRefreshTokenMaxAgeInSeconds: "0" },
			...S,
		},
	};
}

function walletEvent(type: string, fields: object = {}) {
	const eventId = nextEventId++;
	return { type, schemaVersion: 4, eventId, parentHash: "", timestampSeconds: 100 + eventId, ...fields };
}

/**
 * Writes `state` as another client would, then rewrites it the way this
 * wallet does.
 */
async function roundTrip(
	state: unknown,
): Promise<CurrentSchema.WalletStateContainer> {
	const written = await encryptContainer(
		USER_ID,
		state as CurrentSchema.WalletStateContainer,
		identity,
	);
	const rewritten = await encryptContainer(
		USER_ID,
		await decryptContainer(written, identity),
		identity,
	);

	return decryptContainer(rewritten, identity);
}
