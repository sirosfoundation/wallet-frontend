import { WorkerErrorCode } from './types';

export class WorkerError extends Error {
	constructor(
		public readonly code: WorkerErrorCode,
		public readonly message: string,
	) {
		super(message);
		this.code = code;
	}
}

