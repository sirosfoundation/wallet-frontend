import { createContext } from 'react';

export type ToastType =
	| 'success'
	| 'newCredential'
	| 'unsupportedVersion'
	| 'offlineChangesWaiting';

export type ToastPayload = {
	title?: string;
	message?: string;
	duration?: number;
};

export type ToastFn = (type: ToastType, payload?: ToastPayload) => string;

export type ToastAPI = {
	toast: ToastFn;   // single entry point
	remove: (id: string) => void;
};

const ToastContext = createContext<ToastAPI | null>(null);

export default ToastContext;
