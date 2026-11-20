/**
 * Messages sent to the TPC worker.
 */
export type WorkerMessage = {
	id?: number;
} & (
	| {
		action: 'ping',
	}
	| {
		action: 'create',
		credentialId: Uint8Array,
		prfInput: Uint8Array,
		prfOutput: Uint8Array,
	}
	| {
		action: 'load',
		steps: any,
		credentialId: Uint8Array,
		prfOutput: Uint8Array,
		remembered?: Uint8Array,
	}
	| {
		action: 'steps',
	}
	| {
		action: 'status',
	}
	| {
		action: 'reset',
	}
)

type TrustedPasskey = {
	readonly credentialId: Uint8Array
	readonly ecdhPublicKey: Uint8Array
}

/**
 * Responses from the TPC worker, corresponding to {@link WorkerMessage}
 */
export type WorkerResponse = {
	id: number;
	error?: string;
} & (
	| {
		action: 'ping',
		result: true;
	}
	| {
		action: 'create';
		result: {
			headHash: Uint8Array,
			trustedPasskeys: TrustedPasskey[],
		};
	}
	| {
		action: 'load';
		result: {
			headHash: Uint8Array,
			trustedPasskeys: TrustedPasskey[],
		};
	}
	| {
		action: 'steps';
		result: Uint8Array[],
	}
	| {
		action: 'status';
		result: {
			headHash: Uint8Array,
			trustedPasskeys: TrustedPasskey[],
			rejectedSteps?: number,
			rejectedReason?: string,
		};
	}
)

/**
 * Helper to map {@link WorkerMessage} actions to their corresponding
 * {@link WorkerResponse} results.
 */
export type WorkerResult<A extends WorkerMessage['action']> =
	Extract<WorkerResponse, { action: A }>['result'];
