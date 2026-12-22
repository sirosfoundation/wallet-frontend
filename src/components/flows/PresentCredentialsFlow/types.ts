import type { Act, ReviewChoice, ReviewScreen } from '@sirosfoundation/siros-wallet-core';

export type PresentationResult = {
	verifierName: string;
	redirectUri?: string;
	warning?: string;
};

export type PresentationErrorState = {
	title: string;
	description: string;
	err?: Error;
	redirectUri?: string;
	onClose: () => void;
};

export type PresentCredentialsFlowView =
	| { status: 'loading' }
	| {
			status: 'request';
			request: ReviewScreen;
			dcApi?: boolean;
			strongAuthentication: boolean;
			onAccept: (choice: ReviewChoice) => void;
			onDecline: () => void;
		}
	| {
			status: 'held-error';
			recipient: string;
			error: string;
			title?: string;
			description?: string;
			onClose: (act: Act) => void;
		}
	| { status: 'sharing'; messages?: string[]; onCancel?: () => void }
	| {
			status: 'shared';
			result: PresentationResult;
			onClose?: () => void;
		}
	| { status: 'error'; state: PresentationErrorState };
