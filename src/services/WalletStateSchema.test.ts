import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { CredentialKeyPair } from "./WalletStateSchemaCommon";
import { addAlterSettingsEvent, addDeleteBatchEvents, addDeleteCredentialEvent, addDeletePresentationEvent, addNewCredentialEvent, addNewKeypairEvent, addNewPresentationEvent, addSaveCredentialIssuanceSessionEvent, addSetExtensionEvent, CurrentSchema, findMergeBase, foldNextEvent, foldOldEventsIntoBaseState, foldState, mergeEventHistories, SchemaV1, WalletStateExtension } from "./WalletStateSchema";
import { jsonParseTaggedBinary, last } from '@/lib/utils';

const config = vi.hoisted(() => ({ PRESERVE_PRESENTATION_HISTORY: false }));
vi.mock('@/config', async (importOriginal) => ({
	...(await importOriginal<object>()),
	// A getter, so each test can pick the deployment setting.
	get PRESERVE_PRESENTATION_HISTORY() { return config.PRESERVE_PRESENTATION_HISTORY; },
}));


describe("The current WalletStateSchema version", () => {
	it("should successfully apply 'new_credential' events on empty baseState", async () => {
		let container: CurrentSchema.WalletStateContainer = CurrentSchema.WalletStateOperations.initialWalletStateContainer();
		container = await addNewCredentialEvent(container, "cred1", "", "");
		const s1 = CurrentSchema.WalletStateOperations.walletStateReducer(container.S, container.events[0]);

		assert.strictEqual(s1.credentials[0].data, "cred1");
		assert(await CurrentSchema.WalletStateOperations.eventHistoryIsConsistent(container))

		container = await addNewCredentialEvent(container, "cred2", "", "");
		container.S = CurrentSchema.WalletStateOperations.walletStateReducer(s1, container.events[1]);
		assert.strictEqual(container.S.credentials[1].data, "cred2");
	});

	it("should successfully apply 'delete_credential' event on a baseState that includes credentials", async () => {
		let container: CurrentSchema.WalletStateContainer = CurrentSchema.WalletStateOperations.initialWalletStateContainer();
		container = await addNewCredentialEvent(container, "cred1", "", "");
		container.S = CurrentSchema.WalletStateOperations.walletStateReducer(container.S, container.events[0]);
		container = await addDeleteCredentialEvent(
			container,
			(container.events[0] as any).credentialId,
		);
		container.S = CurrentSchema.WalletStateOperations.walletStateReducer(container.S, container.events[1]);
		assert.strictEqual(container.S.credentials.length, 0);
	});

	it("should successfully find the correct point of divergence between two event histories and merge them", async () => {
		let container: CurrentSchema.WalletStateContainer = CurrentSchema.WalletStateOperations.initialWalletStateContainer();
		container = await addNewCredentialEvent(container, "cred1", "", "");
		container = await addNewCredentialEvent(container, "cred2", "", "");
		container = await addDeleteCredentialEvent(
			container,
			(container.events[0] as any).credentialId,
		);

		let container1 = await addNewCredentialEvent(container, "cred1a", "", "");
		container1 = await addNewCredentialEvent(container1, "cred1b", "", "");

		let container2 = await addDeleteCredentialEvent(
			container,
			(container.events[1] as any).credentialId,
		);
		container2 = await addNewCredentialEvent(container2, "cred2x", "", "");
		container2 = await addNewCredentialEvent(container2, "cred2y", "", "");

		const mergeBase = await findMergeBase(container1, container2);
		assert.deepEqual(mergeBase, {
			lastEventHash: container.lastEventHash,
			baseState: container.S,
			commonEvents: container.events,
			uniqueEvents1: container1.events.slice(container.events.length),
			uniqueEvents2: container2.events.slice(container.events.length),
		});

		const merged = await mergeEventHistories(container1, container2);
		const expectMergedEvent2_4 = await CurrentSchema.WalletStateOperations.reparent(container2.events[4], last(container1.events));
		const expectMergedEvent2_5 = await CurrentSchema.WalletStateOperations.reparent(container2.events[5], expectMergedEvent2_4);
		const expectMergedEvent2_3 = await CurrentSchema.WalletStateOperations.reparent(container2.events[3], expectMergedEvent2_5);
		assert.deepEqual(merged, {
			lastEventHash: container.lastEventHash,
			S: container.S,
			events: [
				...container.events,
				...container1.events.slice(3),
				expectMergedEvent2_4,
				expectMergedEvent2_5,
				expectMergedEvent2_3,
			],
		});
	});

	it("mergeEventHistories de-duplicates new_credential events by credentialId.", async () => {
		let container: CurrentSchema.WalletStateContainer = CurrentSchema.WalletStateOperations.initialWalletStateContainer();
		container = await addNewCredentialEvent(container, "cred0", "", "");
		last(container.events).timestampSeconds = 0;

		const container1 = await addNewCredentialEvent(container, "cred1a", "", "");
		last(container1.events).timestampSeconds = 1;
		let container2 = await addNewCredentialEvent(container, "cred2a", "", "");
		last(container2.events).timestampSeconds = 2;
		container2 = await addNewCredentialEvent(container2, "cred2b", "", "");
		last(container2.events).timestampSeconds = 3;
		(container2.events[2] as any).credentialId = (container1.events[1] as any).credentialId;

		{
			const mergedL = await mergeEventHistories(container1, container2);
			assert.deepEqual(mergedL, {
				lastEventHash: container.lastEventHash,
				S: container.S,
				events: [
					...container.events,
					...container2.events.slice(1),
				],
			});
		}

		{
			const mergedR = await mergeEventHistories(container2, container1);
			assert.deepEqual(mergedR, {
				lastEventHash: container.lastEventHash,
				S: container.S,
				events: [
					...container.events,
					container1.events[1],
					await CurrentSchema.WalletStateOperations.reparent(container2.events[1], container1.events[1]),
				],
			});
		}
	});

	it("mergeEventHistories de-duplicates delete_credential events by credentialId.", async () => {
		let container: CurrentSchema.WalletStateContainer = CurrentSchema.WalletStateOperations.initialWalletStateContainer();
		container = await addNewCredentialEvent(container, "cred1", "", "");
		last(container.events).timestampSeconds = 0;
		container = await addNewCredentialEvent(container, "cred2", "", "");
		last(container.events).timestampSeconds = 1;

		const container1 = await addDeleteCredentialEvent(
			container,
			(container.events[0] as any).credentialId,
		);
		last(container1.events).timestampSeconds = 2;
		let container2 = await addDeleteCredentialEvent(
			container,
			(container.events[0] as any).credentialId,
		);
		last(container2.events).timestampSeconds = 3;
		container2 = await addDeleteCredentialEvent(container2, (container.events[1] as any).credentialId);
		last(container2.events).timestampSeconds = 4;

		{
			const mergedL = await mergeEventHistories(container1, container2);
			assert.deepEqual(mergedL, {
				lastEventHash: container.lastEventHash,
				S: container.S,
				events: [
					...container.events,
					...container2.events.slice(2),
				],
			});
		}

		{
			const mergedR = await mergeEventHistories(container2, container1);
			assert.deepEqual(mergedR, {
				lastEventHash: container.lastEventHash,
				S: container.S,
				events: [
					...container.events,
					container1.events[2],
					await CurrentSchema.WalletStateOperations.reparent(container2.events[3], container1.events[2]),
				],
			});
		}
	});

	it("mergeEventHistories de-duplicates new_keypair events by kid.", async () => {
		let container: CurrentSchema.WalletStateContainer = CurrentSchema.WalletStateOperations.initialWalletStateContainer();
		container = await addNewKeypairEvent(container, "kid0", { did: "did0" } as CredentialKeyPair);
		last(container.events).timestampSeconds = 0;

		const container1 = await addNewKeypairEvent(container, "kid1", { did: "did1" } as CredentialKeyPair);
		last(container1.events).timestampSeconds = 1;
		let container2 = await addNewKeypairEvent(container, "kid2", { did: "did2" } as CredentialKeyPair);
		last(container2.events).timestampSeconds = 2;
		container2 = await addNewKeypairEvent(container2, "kid1", { did: "did3" } as CredentialKeyPair);
		last(container2.events).timestampSeconds = 3;

		{
			const mergedL = await mergeEventHistories(container1, container2);
			assert.deepEqual(mergedL, {
				lastEventHash: container.lastEventHash,
				S: container.S,
				events: [
					...container.events,
					...container2.events.slice(1),
				],
			});
		}

		{
			const mergedR = await mergeEventHistories(container2, container1);
			assert.deepEqual(mergedR, {
				lastEventHash: container.lastEventHash,
				S: container.S,
				events: [
					...container.events,
					container1.events[1],
					await CurrentSchema.WalletStateOperations.reparent(container2.events[1], container1.events[1]),
				],
			});
		}
	});

	it("mergeEventHistories de-duplicates delete_keypair events by kid.", async () => {
		let container: CurrentSchema.WalletStateContainer = CurrentSchema.WalletStateOperations.initialWalletStateContainer();
		container = await addNewKeypairEvent(container, "kid0", { did: "did0" } as CredentialKeyPair);
		last(container.events).timestampSeconds = 0;
		container = await addNewKeypairEvent(container, "kid1", { did: "did1" } as CredentialKeyPair);
		last(container.events).timestampSeconds = 1;

		const container1 = await addNewKeypairEvent(container, "kid2", { did: "did2" } as CredentialKeyPair);
		last(container1.events).timestampSeconds = 2;
		let container2 = await addNewKeypairEvent(container, "kid3", { did: "did3" } as CredentialKeyPair);
		last(container2.events).timestampSeconds = 3;
		container2 = await addNewKeypairEvent(container2, "kid2", { did: "did4" } as CredentialKeyPair);
		last(container2.events).timestampSeconds = 4;

		{
			const mergedL = await mergeEventHistories(container1, container2);
			assert.deepEqual(mergedL, {
				lastEventHash: container.lastEventHash,
				S: container.S,
				events: [
					...container.events,
					...container2.events.slice(2),
				],
			});
		}

		{
			const mergedR = await mergeEventHistories(container2, container1);
			assert.deepEqual(mergedR, {
				lastEventHash: container.lastEventHash,
				S: container.S,
				events: [
					...container.events,
					container1.events[2],
					await CurrentSchema.WalletStateOperations.reparent(container2.events[2], container1.events[2]),
				],
			});
		}
	});

	it("mergeEventHistories de-duplicates new_presentation events by presentationId, and keeps the oldest.", async () => {
		let container: CurrentSchema.WalletStateContainer = CurrentSchema.WalletStateOperations.initialWalletStateContainer();
		container = await addNewPresentationEvent(container, 0, "data0", [], 0, "");
		last(container.events).timestampSeconds = 0;

		const container1 = await addNewPresentationEvent(container, 1, "data1", [], 0, "");
		last(container1.events).timestampSeconds = 1;
		let container2 = await addNewPresentationEvent(container, 2, "data2a", [], 0, "");
		last(container2.events).timestampSeconds = 2;
		container2 = await addNewPresentationEvent(container2, 3, "data2b", [], 0, "");
		last(container2.events).timestampSeconds = 3;
		(container2.events[2] as any).presentationId = (container1.events[1] as any).presentationId;

		const mergedL = await mergeEventHistories(container1, container2);
		assert.deepEqual(mergedL, {
			lastEventHash: container.lastEventHash,
			S: container.S,
			events: [
				...container.events,
				container1.events[1],
				await CurrentSchema.WalletStateOperations.reparent(container2.events[1], container1.events[1]),
			],
		});
		const mergedR = await mergeEventHistories(container2, container1);
		assert.deepEqual(mergedR, mergedL);
	});

	it("mergeEventHistories de-duplicates delete_presentation events by presentationId, and keeps the oldest.", async () => {
		let container: CurrentSchema.WalletStateContainer = CurrentSchema.WalletStateOperations.initialWalletStateContainer();
		container = await addNewPresentationEvent(container, 1, "", [], 2, "");
		last(container.events).timestampSeconds = 0;
		container = await addNewPresentationEvent(container, 1, "", [], 2, "");
		last(container.events).timestampSeconds = 1;

		const container1 = await addDeletePresentationEvent(
			container,
			(container.events[0] as any).presentationId,
		);
		last(container1.events).timestampSeconds = 2;
		let container2 = await addDeletePresentationEvent(
			container,
			(container.events[0] as any).presentationId,
		);
		last(container2.events).timestampSeconds = 3;
		container2 = await addDeletePresentationEvent(container2, (container.events[1] as any).presentationId);
		last(container2.events).timestampSeconds = 4;

		const mergedL = await mergeEventHistories(container1, container2);
		assert.deepEqual(mergedL, {
			lastEventHash: container.lastEventHash,
			S: container.S,
			events: [
				...container.events,
				container1.events[2],
				await CurrentSchema.WalletStateOperations.reparent(container2.events[3], container1.events[2]),
			],
		});
		const mergedR = await mergeEventHistories(container2, container1);
		assert.deepEqual(mergedR, mergedL);
	});

	it("mergeEventHistories overwrites conflicting alter_settings events with the latest one.", async () => {
		const defaultSettings: CurrentSchema.WalletStateSettings = { openidRefreshTokenMaxAgeInSeconds: '0' };
		let container: CurrentSchema.WalletStateContainer = CurrentSchema.WalletStateOperations.initialWalletStateContainer();
		container = await addAlterSettingsEvent(container, { ...defaultSettings, foo: "bar" });
		last(container.events).timestampSeconds = 0;

		const container1 = await addAlterSettingsEvent(container, { ...defaultSettings, foo: "boo" });
		last(container1.events).timestampSeconds = 1;
		let container2 = await addAlterSettingsEvent(container, { ...defaultSettings, foo: "far" });
		last(container2.events).timestampSeconds = 2;
		container2 = await addAlterSettingsEvent(container2, { ...defaultSettings, foo: "zoo" });
		last(container2.events).timestampSeconds = 3;
		assert.notDeepEqual(container1.events[1], container2.events[1]);

		const mergedL = await mergeEventHistories(container1, container2);
		assert.deepEqual(mergedL, {
			lastEventHash: container.lastEventHash,
			S: container.S,
			events: [
				...container.events,
				{
					...container2.events[2],
					parentHash: container2.events[1].parentHash,
				},
			],
		});
		const mergedR = await mergeEventHistories(container2, container1);
		assert.deepEqual(mergedR, mergedL);
	});

	it("persists and folds the dpop field on a credential issuance session.", async () => {
		let container: CurrentSchema.WalletStateContainer = CurrentSchema.WalletStateOperations.initialWalletStateContainer();
		const dpop = {
			dpopJti: "jti0",
			dpopPrivateKeyJwk: { kty: "EC", crv: "P-256", x: "x", y: "y", d: "d" },
			dpopPublicKeyJwk: { kty: "EC", crv: "P-256", x: "x", y: "y" },
			dpopAlg: "ES256",
		};
		container = await addSaveCredentialIssuanceSessionEvent(
			container, 0, "iss0", "", "", "",
			undefined, dpop,
		);

		const folded = await foldOldEventsIntoBaseState(container, -1);

		assert.equal(folded.S.credentialIssuanceSessions.length, 1);
		assert.deepEqual(folded.S.credentialIssuanceSessions[0].dpop, dpop);
	});

	it("mergeEventHistories de-duplicates save_credential_issuance_session events by eventId.", async () => {
		let container: CurrentSchema.WalletStateContainer = CurrentSchema.WalletStateOperations.initialWalletStateContainer();
		container = await addSaveCredentialIssuanceSessionEvent(container, 0, "iss0", "", "", "");
		last(container.events).timestampSeconds = 0;

		const container1 = await addSaveCredentialIssuanceSessionEvent(container, 1, "iss1", "", "", "");
		last(container1.events).timestampSeconds = 1;
		let container2 = await addSaveCredentialIssuanceSessionEvent(container, 2, "iss2a", "", "", "");
		last(container2.events).timestampSeconds = 2;
		container2 = await addSaveCredentialIssuanceSessionEvent(container2, 3, "iss2b", "", "", "");
		last(container2.events).timestampSeconds = 3;
		container2.events[2].eventId = container1.events[1].eventId;

		const mergedL = await mergeEventHistories(container1, container2);
		assert.deepEqual(mergedL, {
			lastEventHash: container.lastEventHash,
			S: container.S,
			events: [
				...container.events,
				...container2.events.slice(1),
			],
		});
		const mergedR = await mergeEventHistories(container2, container1);
		assert.deepEqual(mergedR, {
			lastEventHash: container.lastEventHash,
			S: container.S,
			events: [
				...container.events,
				container1.events[1],
				await CurrentSchema.WalletStateOperations.reparent(container2.events[1], container1.events[1]),
			],
		});
	});

	it("resolves a trivial merge by returning the container unchanged.", async () => {
		let container: CurrentSchema.WalletStateContainer = CurrentSchema.WalletStateOperations.initialWalletStateContainer();
		container = await addNewCredentialEvent(container, "cred1", "", "");
		container = await addDeleteCredentialEvent(
			container,
			(container.events[0] as any).credentialId,
		);

		const mergeBase = await findMergeBase(container, container);
		assert.deepEqual(mergeBase, {
			lastEventHash: container.lastEventHash,
			baseState: container.S,
			commonEvents: container.events,
			uniqueEvents1: [],
			uniqueEvents2: [],
		});

		const merged = await mergeEventHistories(container, container);
		assert.deepEqual(merged, container);
	});

	it("resolves a trivial merge where one container has fully folded history by returning the unfolded container unchanged.", async () => {
		let container: CurrentSchema.WalletStateContainer = CurrentSchema.WalletStateOperations.initialWalletStateContainer();
		container = await addNewCredentialEvent(container, "cred1", "", "");
		container = await addDeleteCredentialEvent(
			container,
			(container.events[0] as any).credentialId,
		);

		const folded = await foldOldEventsIntoBaseState(container, -1);

		const mergeBaseL = await findMergeBase(container, folded);
		assert.deepEqual(mergeBaseL, {
			lastEventHash: container.lastEventHash,
			baseState: container.S,
			commonEvents: container.events,
			uniqueEvents1: [],
			uniqueEvents2: [],
		});
		const mergeBaseR = await findMergeBase(folded, container);
		assert.deepEqual(mergeBaseR, mergeBaseL);

		const mergedL = await mergeEventHistories(container, folded);
		assert.deepEqual(mergedL, container);
		const mergedR = await mergeEventHistories(folded, container);
		assert.deepEqual(mergedR, mergedL);
	});

	it("resolves a fast-forward merge by returning the younger container unchanged.", async () => {
		let container: CurrentSchema.WalletStateContainer = CurrentSchema.WalletStateOperations.initialWalletStateContainer();
		container = await addNewCredentialEvent(container, "cred1", "", "");
		container = await addDeleteCredentialEvent(
			container,
			(container.events[0] as any).credentialId,
		);

		let container2 = await addNewCredentialEvent(container, "cred2", "", "");

		const mergeBaseL = await findMergeBase(container, container2);
		assert.deepEqual(mergeBaseL, {
			lastEventHash: container.lastEventHash,
			baseState: container.S,
			commonEvents: container.events,
			uniqueEvents1: [],
			uniqueEvents2: container2.events.slice(container.events.length),
		});
		const mergeBaseR = await findMergeBase(container2, container);
		assert.deepEqual(mergeBaseR, {
			lastEventHash: container.lastEventHash,
			baseState: container.S,
			commonEvents: container.events,
			uniqueEvents1: container2.events.slice(container.events.length),
			uniqueEvents2: [],
		});

		const mergedR = await mergeEventHistories(container, container2);
		assert.deepEqual(mergedR, container2);
		const mergedL = await mergeEventHistories(container2, container);
		assert.deepEqual(mergedL, mergedR);
	});

	it("correctly merges diverged containers when one container is partially folded.", async () => {
		let container: CurrentSchema.WalletStateContainer = CurrentSchema.WalletStateOperations.initialWalletStateContainer();
		container = await addNewCredentialEvent(container, "cred1", "", "");
		container = await addDeleteCredentialEvent(
			container,
			(container.events[0] as any).credentialId,
		);

		{
			let container1a = await addNewCredentialEvent(container, "cred2a", "", "");
			let container2a = await addNewCredentialEvent(
				await foldNextEvent(container),
				"cred2b", "", "");

			const mergeBaseL = await findMergeBase(container1a, container2a);
			assert.deepEqual(mergeBaseL, {
				lastEventHash: container.lastEventHash,
				baseState: container.S,
				commonEvents: container.events,
				uniqueEvents1: container1a.events.slice(container.events.length),
				uniqueEvents2: container2a.events.slice(container.events.length - 1),
			});
			const mergeBaseR = await findMergeBase(container2a, container1a);
			assert.deepEqual(mergeBaseR, mergeBaseR);

			const mergedR = await mergeEventHistories(container1a, container2a);
			assert.deepEqual(
				mergedR,
				{
					...container,
					events: [
						...container1a.events,
						{
							...last(container2a.events),
							parentHash: await CurrentSchema.WalletStateOperations.calculateEventHash(last(container1a.events)),
						},
					],
				},
			);

			const mergedL = await mergeEventHistories(container2a, container1a);
			assert.deepEqual(mergedL, mergedR);
		}

		{
			let container1b = await addNewCredentialEvent(
				await foldNextEvent(container),
				"cred2a", "", "");

			let container2b = await addNewCredentialEvent(
				await foldNextEvent(await foldNextEvent(container)),
				"cred2b", "", "");

			const mergeBaseR = await findMergeBase(container1b, container2b);
			assert.deepEqual(mergeBaseR, {
				lastEventHash: container.events[1].parentHash,
				baseState: container1b.S,
				commonEvents: container1b.events.slice(0, container1b.events.length - 1),
				uniqueEvents1: container1b.events.slice(container1b.events.length - 1),
				uniqueEvents2: container2b.events.slice(container1b.events.length - 2),
			});
			const mergedR = await mergeEventHistories(container1b, container2b);
			assert.deepEqual(
				mergedR,
				{
					...container1b,
					events: [
						...container1b.events,
						{
							...last(container2b.events),
							parentHash: await CurrentSchema.WalletStateOperations.calculateEventHash(last(container1b.events)),
						},
					],
				},
			);

			const mergeBaseL = await findMergeBase(container1b, container2b);
			assert.deepEqual(mergeBaseL, mergeBaseR);
			const mergedL = await mergeEventHistories(container2b, container1b);
			assert.deepEqual(mergedL, mergedR);
		}
	});

	it("should successfully fold one event at a time", async () => {
		let container = CurrentSchema.WalletStateOperations.initialWalletStateContainer();
		container = await addNewCredentialEvent(container, "cred1", "", "");
		const e1Hash = await CurrentSchema.WalletStateOperations.calculateEventHash(container.events[0]);
		container = await foldOldEventsIntoBaseState(container, -1);
		container = await addNewCredentialEvent(container, "cred2", "", "");
		const e2Hash = await CurrentSchema.WalletStateOperations.calculateEventHash(container.events[0]);

		assert.strictEqual(container.lastEventHash, e1Hash);
		container = await foldOldEventsIntoBaseState(container, -1);
		assert.strictEqual(container.lastEventHash, e2Hash);
	});


	it("should successfully fold both events at once", async () => {
		let container: CurrentSchema.WalletStateContainer = CurrentSchema.WalletStateOperations.initialWalletStateContainer();
		container = await addNewCredentialEvent(container, "cred1", "", "");
		container = await addNewCredentialEvent(container, "cred2", "", "");
		const e2Hash = await CurrentSchema.WalletStateOperations.calculateEventHash(container.events[1]);
		container = await foldOldEventsIntoBaseState(container, -1);
		assert.strictEqual(container.lastEventHash, e2Hash);
	});

	it("foldOldEventsIntoBaseState does not modify the parent hashes of unfolded events.", async () => {
		const now = Date.now() / 1000;
		let container: CurrentSchema.WalletStateContainer = CurrentSchema.WalletStateOperations.initialWalletStateContainer();

		container = await addNewCredentialEvent(container, "cred1", "", "");
		last(container.events).timestampSeconds = now - 10;

		container = await addNewCredentialEvent(container, "cred2", "", "");
		last(container.events).timestampSeconds = now + 10;

		const folded = await foldOldEventsIntoBaseState(container, 0);

		assert.deepEqual(folded.events, container.events.slice(1));
		assert.strictEqual(folded.lastEventHash, container.events[1].parentHash);
	});

	it("mergeEventHistories maintains the per-branch order of events.", async () => {
		let container: CurrentSchema.WalletStateContainer = CurrentSchema.WalletStateOperations.initialWalletStateContainer();
		container = await addNewCredentialEvent(container, "cred1", "", "");
		last(container.events).timestampSeconds = 0;
		container = await addNewCredentialEvent(container, "cred2", "", "");
		last(container.events).timestampSeconds = 1;
		container = await addDeleteCredentialEvent(container, (container.events[0] as any).credentialId);
		last(container.events).timestampSeconds = 2;

		let container1 = await addNewCredentialEvent(container, "cred1a", "", "");
		last(container1.events).timestampSeconds = 10;
		container1 = await addNewCredentialEvent(container1, "cred1b", "", "");
		last(container1.events).timestampSeconds = 20;

		let container2 = await addDeleteCredentialEvent(container, (container.events[1] as any).credentialId);
		last(container2.events).timestampSeconds = 15;
		container2 = await addNewCredentialEvent(container2, "cred2x", "", "");
		last(container2.events).timestampSeconds = 16;
		container2 = await addNewCredentialEvent(container2, "cred2y", "", "");
		last(container2.events).timestampSeconds = 25;

		const merged = await mergeEventHistories(container1, container2);
		const expectEvent4 = container1.events[3];
		const expectEvent5 = await CurrentSchema.WalletStateOperations.reparent(container2.events[3], expectEvent4);
		const expectEvent6 = await CurrentSchema.WalletStateOperations.reparent(container2.events[4], expectEvent5);
		const expectEvent7 = await CurrentSchema.WalletStateOperations.reparent(container1.events[4], expectEvent6);
		const expectEvent8 = await CurrentSchema.WalletStateOperations.reparent(container2.events[5], expectEvent7);
		assert.deepEqual(merged, {
			lastEventHash: container.lastEventHash,
			S: container.S,
			events: [
				...container.events,
				expectEvent4,
				expectEvent5,
				expectEvent6,
				expectEvent7,
				expectEvent8,
			],
		});
	});

	it("mergeEventHistories orders events first in ascending order of schemaVersion.", async () => {
		const container: SchemaV1.WalletStateContainer = jsonParseTaggedBinary("{\"lastEventHash\":\"\",\"events\":[{\"schemaVersion\":1,\"eventId\":1950214055,\"parentHash\":\"\",\"timestampSeconds\":0,\"type\":\"new_credential\",\"credentialId\":4048680674,\"data\":\"cred1\",\"format\":\"\",\"kid\":\"\",\"batchId\":0,\"credentialIssuerIdentifier\":\"\",\"credentialConfigurationId\":\"\",\"instanceId\":0},{\"schemaVersion\":1,\"eventId\":1458724476,\"parentHash\":\"4cb7a44642b3d07a8b521878fa892a38047db4dc2cdc7997a6366bffe9b234f7\",\"timestampSeconds\":1,\"type\":\"new_credential\",\"credentialId\":1776982089,\"data\":\"cred2\",\"format\":\"\",\"kid\":\"\",\"batchId\":0,\"credentialIssuerIdentifier\":\"\",\"credentialConfigurationId\":\"\",\"instanceId\":0},{\"schemaVersion\":1,\"eventId\":3856394471,\"parentHash\":\"8e560270b533d63fc32019eb3b4b4f43c0ad3332cca4f1967e61f82f00fb1fe2\",\"timestampSeconds\":2,\"type\":\"delete_credential\",\"credentialId\":4048680674}],\"S\":{\"schemaVersion\":1,\"credentials\":[],\"presentations\":[],\"keypairs\":[],\"credentialIssuanceSessions\":[],\"settings\":{\"openidRefreshTokenMaxAgeInSeconds\":\"0\"}}}");

		let container1v1: SchemaV1.WalletStateContainer = jsonParseTaggedBinary("{\"lastEventHash\":\"\",\"events\":[{\"schemaVersion\":1,\"eventId\":1950214055,\"parentHash\":\"\",\"timestampSeconds\":0,\"type\":\"new_credential\",\"credentialId\":4048680674,\"data\":\"cred1\",\"format\":\"\",\"kid\":\"\",\"batchId\":0,\"credentialIssuerIdentifier\":\"\",\"credentialConfigurationId\":\"\",\"instanceId\":0},{\"schemaVersion\":1,\"eventId\":1458724476,\"parentHash\":\"4cb7a44642b3d07a8b521878fa892a38047db4dc2cdc7997a6366bffe9b234f7\",\"timestampSeconds\":1,\"type\":\"new_credential\",\"credentialId\":1776982089,\"data\":\"cred2\",\"format\":\"\",\"kid\":\"\",\"batchId\":0,\"credentialIssuerIdentifier\":\"\",\"credentialConfigurationId\":\"\",\"instanceId\":0},{\"schemaVersion\":1,\"eventId\":3856394471,\"parentHash\":\"8e560270b533d63fc32019eb3b4b4f43c0ad3332cca4f1967e61f82f00fb1fe2\",\"timestampSeconds\":2,\"type\":\"delete_credential\",\"credentialId\":4048680674},{\"schemaVersion\":1,\"eventId\":2099289418,\"parentHash\":\"57ffbdbd82ffd7fb0edd8b3d87260dc315c80ecece7f8a2864a9285769acfe3a\",\"timestampSeconds\":10,\"type\":\"new_credential\",\"credentialId\":3764118715,\"data\":\"cred1a\",\"format\":\"\",\"kid\":\"\",\"batchId\":0,\"credentialIssuerIdentifier\":\"\",\"credentialConfigurationId\":\"\",\"instanceId\":0}],\"S\":{\"schemaVersion\":1,\"credentials\":[],\"presentations\":[],\"keypairs\":[],\"credentialIssuanceSessions\":[],\"settings\":{\"openidRefreshTokenMaxAgeInSeconds\":\"0\"}}}");
		let container1 = await addNewCredentialEvent(container1v1, "cred1b", "", "");
		container1.events[4].timestampSeconds = 11;

		let container2v1: SchemaV1.WalletStateContainer = jsonParseTaggedBinary("{\"lastEventHash\":\"\",\"events\":[{\"schemaVersion\":1,\"eventId\":1950214055,\"parentHash\":\"\",\"timestampSeconds\":0,\"type\":\"new_credential\",\"credentialId\":4048680674,\"data\":\"cred1\",\"format\":\"\",\"kid\":\"\",\"batchId\":0,\"credentialIssuerIdentifier\":\"\",\"credentialConfigurationId\":\"\",\"instanceId\":0},{\"schemaVersion\":1,\"eventId\":1458724476,\"parentHash\":\"4cb7a44642b3d07a8b521878fa892a38047db4dc2cdc7997a6366bffe9b234f7\",\"timestampSeconds\":1,\"type\":\"new_credential\",\"credentialId\":1776982089,\"data\":\"cred2\",\"format\":\"\",\"kid\":\"\",\"batchId\":0,\"credentialIssuerIdentifier\":\"\",\"credentialConfigurationId\":\"\",\"instanceId\":0},{\"schemaVersion\":1,\"eventId\":3856394471,\"parentHash\":\"8e560270b533d63fc32019eb3b4b4f43c0ad3332cca4f1967e61f82f00fb1fe2\",\"timestampSeconds\":2,\"type\":\"delete_credential\",\"credentialId\":4048680674},{\"schemaVersion\":1,\"eventId\":2509657177,\"parentHash\":\"57ffbdbd82ffd7fb0edd8b3d87260dc315c80ecece7f8a2864a9285769acfe3a\",\"timestampSeconds\":20,\"type\":\"delete_credential\",\"credentialId\":1776982089},{\"schemaVersion\":1,\"eventId\":3947301554,\"parentHash\":\"416d0b4c67622465202f40891bc9ab618671ca804af3f01bf9d9c18087436620\",\"timestampSeconds\":21,\"type\":\"new_credential\",\"credentialId\":3745183927,\"data\":\"cred2x\",\"format\":\"\",\"kid\":\"\",\"batchId\":0,\"credentialIssuerIdentifier\":\"\",\"credentialConfigurationId\":\"\",\"instanceId\":0}],\"S\":{\"schemaVersion\":1,\"credentials\":[],\"presentations\":[],\"keypairs\":[],\"credentialIssuanceSessions\":[],\"settings\":{\"openidRefreshTokenMaxAgeInSeconds\":\"0\"}}}");
		let container2 = await addNewCredentialEvent(container2v1, "cred2y", "", "");
		container2.events[5].timestampSeconds = 22;

		const merged = await mergeEventHistories(container1, container2);
		const expectEvent4 = container1.events[3];
		const expectEvent5 = await CurrentSchema.WalletStateOperations.reparent(container2.events[3], expectEvent4);
		const expectEvent6 = await CurrentSchema.WalletStateOperations.reparent(container2.events[4], expectEvent5);
		const expectEvent7 = await CurrentSchema.WalletStateOperations.reparent(container1.events[4], expectEvent6);
		const expectEvent8 = await CurrentSchema.WalletStateOperations.reparent(container2.events[5], expectEvent7);
		assert.deepEqual(merged, {
			lastEventHash: container.lastEventHash,
			S: container.S,
			events: [
				...container.events,
				expectEvent4,
				expectEvent5,
				expectEvent6,
				expectEvent7,
				expectEvent8,
			],
		});
	});
});

describe("Merging set_extension events across schema versions", () => {
	it("merges set_extension stamped 3 written on two devices", async () => {
		const merged = await mergeEventHistories(
			await branch([setExtension({ key: "a", value: "1" }, 3)]),
			await branch([setExtension({ key: "b", value: "2" }, 3)]),
		);
		const S = foldState(merged as CurrentSchema.WalletStateContainer);
		expect(S.extensions["ns"]).toEqual({ a: "1", b: "2" });
	});

	it("lets a newer set_extension stamped 3 win over an older one stamped 4", async () => {
		const merged = await mergeEventHistories(
			await branch([setExtension({ key: "k", value: "new", timestampSeconds: 300 }, 3)]),
			await branch([setExtension({ key: "k", value: "old", timestampSeconds: 200 }, 4)]),
		);
		const S = foldState(merged as CurrentSchema.WalletStateContainer);
		expect(S.extensions["ns"]["k"]).toBe("new");
	});
});

describe("addSetExtensionEvent", () => {
	it("writes a set_extension event of the current schema version", async () => {
		const container = await addSetExtensionEvent(empty(), "ns", "k", "v");

		expect(last(container.events)).toMatchObject({
			type: "set_extension",
			schemaVersion: CurrentSchema.SCHEMA_VERSION,
			namespace: "ns",
			key: "k",
			value: "v",
		});
		expect(foldState(container).extensions).toEqual({ ns: { k: "v" } });
	});

	it("lets a later value overwrite an earlier one", async () => {
		let container = await addSetExtensionEvent(empty(), "ns", "k", "v1");
		container = await addSetExtensionEvent(container, "ns", "k", "v2");

		expect(foldState(container).extensions).toEqual({ ns: { k: "v2" } });
	});

	it("removes only the entry a null value names", async () => {
		let container = await addSetExtensionEvent(empty(), "ns", "a", "1");
		container = await addSetExtensionEvent(container, "ns", "b", "2");
		container = await addSetExtensionEvent(container, "other", "a", "3");
		container = await addSetExtensionEvent(container, "ns", "a", null);

		expect(foldState(container).extensions).toEqual({ ns: { b: "2" }, other: { a: "3" } });
	});

	it("keeps a removed entry removed after folding old events", async () => {
		let container = await addSetExtensionEvent(empty(), "ns", "k", "v");
		container = await addSetExtensionEvent(container, "ns", "k", null);
		container = await foldOldEventsIntoBaseState(container, -1);

		expect(container.events).toHaveLength(0);
		expect(foldState(container).extensions?.["ns"]).not.toHaveProperty("k");
	});

	it("lets a removal on one device win over an older write on another", async () => {
		const base = await addSetExtensionEvent(empty(), "ns", "k", "v1");
		last(base.events).timestampSeconds = 100;

		const removed = await addSetExtensionEvent(base, "ns", "k", null);
		last(removed.events).timestampSeconds = 300;

		const rewritten = await addSetExtensionEvent(base, "ns", "k", "v2");
		last(rewritten.events).timestampSeconds = 200;

		const merged = await mergeEventHistories(removed, rewritten);

		expect(foldState(merged as CurrentSchema.WalletStateContainer).extensions?.["ns"]).not.toHaveProperty("k");
	});

	it("lets a newer write on one device win over an older removal on another", async () => {
		const base = await addSetExtensionEvent(empty(), "ns", "k", "v1");
		last(base.events).timestampSeconds = 100;

		const removed = await addSetExtensionEvent(base, "ns", "k", null);
		last(removed.events).timestampSeconds = 200;

		const rewritten = await addSetExtensionEvent(base, "ns", "k", "v2");
		last(rewritten.events).timestampSeconds = 300;

		const merged = await mergeEventHistories(removed, rewritten);

		expect(foldState(merged as CurrentSchema.WalletStateContainer).extensions).toEqual({ ns: { k: "v2" } });
	});
});

describe("addDeleteBatchEvents", () => {
	afterEach(() => {
		config.PRESERVE_PRESENTATION_HISTORY = false;
	});

	it("deletes every credential in the batch and leaves the others", async () => {
		const state = foldState(await addDeleteBatchEvents(await seed(), 1));

		expect(state.credentials.map((c) => c.credentialId)).toEqual([201]);
	});

	it("deletes the batch's keypair but keeps one still used by another credential", async () => {
		const state = foldState(await addDeleteBatchEvents(await seed(), 1));

		expect(state.keypairs.map((k) => k.kid)).toEqual(['kid-2']);
	});

	it("keeps a keypair the replacement batch already reuses", async () => {
		let container = await seed();
		// A new batch 3 issued against the same key as batch 1.
		container = await addNewCredentialEvent(container, 'c3', 'mso_mdoc', 'kid-1', 3, '', '', 0, 301);

		const state = foldState(await addDeleteBatchEvents(container, 1, { replacedBy: 3 }));

		expect(state.keypairs.map((k) => k.kid).sort()).toEqual(['kid-1', 'kid-2']);
	});

	it("deletes the batch's refresh entry and leaves the others", async () => {
		const state = foldState(await addDeleteBatchEvents(await seed(), 1));
		const refresh = state.extensions?.[WalletStateExtension.OID4VCI_REFRESH];

		expect(refresh?.['1']).toBeFalsy();
		expect(refresh?.['2']).toBe('refresh-2');
	});

	it("does nothing to refresh entries when the batch has none", async () => {
		let container: CurrentSchema.WalletStateContainer =
			CurrentSchema.WalletStateOperations.initialWalletStateContainer();
		container = await addNewCredentialEvent(container, 'c9', 'mso_mdoc', 'kid-9', 9, '', '', 0, 901);

		const deleted = await addDeleteBatchEvents(container, 9);

		expect(foldState(deleted).credentials).toEqual([]);
		expect(deleted.events.slice(container.events.length).map((e) => e.type))
			.toEqual(['delete_credential', 'delete_keypair']);
	});

	it("deletes the batch's notifications when nothing replaces it", async () => {
		const state = foldState(await addDeleteBatchEvents(await seed(), 1));
		const notifications = state.extensions?.[WalletStateExtension.NOTIFICATIONS];

		expect(notifications?.['n-1']).toBeFalsy();
		expect(notifications?.['n-2']).toBe(notification(2));
	});

	it("moves the batch's notifications onto the replacement batch", async () => {
		const state = foldState(await addDeleteBatchEvents(await seed(), 1, { replacedBy: 7 }));
		const moved = state.extensions?.[WalletStateExtension.NOTIFICATIONS]?.['n-1'];

		expect(moved).toBeTruthy();
		expect(JSON.parse(moved as string)).toMatchObject({
			id: 'n-1',
			subject: { kind: 'credential', id: '7' },
		});
	});

	it("leaves a notification whose stored value is not JSON", async () => {
		let container = await seed();
		container = await addSetExtensionEvent(container, WalletStateExtension.NOTIFICATIONS, 'broken', 'not json');

		const state = foldState(await addDeleteBatchEvents(container, 1));

		expect(state.extensions?.[WalletStateExtension.NOTIFICATIONS]?.['broken']).toBe('not json');
	});

	it("deletes presentations that used the batch when history is not preserved", async () => {
		const state = foldState(await addDeleteBatchEvents(await seed(), 1));

		expect(state.presentations.map((p) => p.data)).toEqual(['p2']);
	});

	it("keeps presentations on a plain delete when history is preserved", async () => {
		config.PRESERVE_PRESENTATION_HISTORY = true;

		const state = foldState(await addDeleteBatchEvents(await seed(), 1));

		expect(state.presentations.map((p) => p.data).sort()).toEqual(['p1', 'p2']);
	});

	it("keeps presentation history when the batch is being replaced", async () => {
		const state = foldState(await addDeleteBatchEvents(await seed(), 1, { replacedBy: 7 }));

		expect(state.presentations.map((p) => p.data).sort()).toEqual(['p1', 'p2']);
	});

	it("is a no-op for a batch that does not exist", async () => {
		const container = await seed();

		const after = await addDeleteBatchEvents(container, 999);

		expect(after.events).toHaveLength(container.events.length);
	});

	it("refuses to replace a batch that no longer exists", async () => {
		await expect(addDeleteBatchEvents(await seed(), 999, { replacedBy: 7 }))
			.rejects.toThrow('Batch 999 no longer exists');
	});
});

function empty(): CurrentSchema.WalletStateContainer {
	return CurrentSchema.WalletStateOperations.initialWalletStateContainer();
}

let nextSetExtensionEventId = 1;
function setExtension(fields: object, schemaVersion: number) {
	const eventId = nextSetExtensionEventId++;
	return { type: "set_extension", schemaVersion, eventId, parentHash: "", timestampSeconds: 100 + eventId, namespace: "ns", ...fields };
}

// A container that branches off the empty initial container, with a valid event chain.
async function branch(events: object[]): Promise<CurrentSchema.WalletStateContainer> {
	const container = CurrentSchema.WalletStateOperations.initialWalletStateContainer();
	let parentHash = container.lastEventHash;
	for (const e of events) {
		const linked = { ...e, parentHash } as CurrentSchema.WalletSessionEvent;
		container.events.push(linked);
		parentHash = await CurrentSchema.WalletStateOperations.calculateEventHash(linked);
	}
	return container;
}

function notification(batchId: number): string {
	return JSON.stringify({
		id: `n-${batchId}`,
		type: 'credential-changed',
		subject: { kind: 'credential', id: String(batchId) },
	});
}

/**
 * Two batches: 1 is the one being deleted, 2 survives. Each has its own
 * keypair, refresh entry, notification and presentation.
 */
async function seed(): Promise<CurrentSchema.WalletStateContainer> {
	const keypair = {} as CredentialKeyPair;
	let container: CurrentSchema.WalletStateContainer =
		CurrentSchema.WalletStateOperations.initialWalletStateContainer();

	container = await addNewKeypairEvent(container, 'kid-1', keypair);
	container = await addNewKeypairEvent(container, 'kid-2', keypair);
	container = await addNewCredentialEvent(container, 'c1a', 'mso_mdoc', 'kid-1', 1, '', '', 0, 101);
	container = await addNewCredentialEvent(container, 'c1b', 'mso_mdoc', 'kid-1', 1, '', '', 1, 102);
	container = await addNewCredentialEvent(container, 'c2', 'mso_mdoc', 'kid-2', 2, '', '', 0, 201);

	container = await addSetExtensionEvent(container, WalletStateExtension.OID4VCI_REFRESH, '1', 'refresh-1');
	container = await addSetExtensionEvent(container, WalletStateExtension.OID4VCI_REFRESH, '2', 'refresh-2');
	container = await addSetExtensionEvent(container, WalletStateExtension.NOTIFICATIONS, 'n-1', notification(1));
	container = await addSetExtensionEvent(container, WalletStateExtension.NOTIFICATIONS, 'n-2', notification(2));

	container = await addNewPresentationEvent(container, 1, 'p1', [101], 1000, 'verifier');
	container = await addNewPresentationEvent(container, 2, 'p2', [201], 1000, 'verifier');

	return container;
}
