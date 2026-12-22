// Imperative bridge for firing toasts outside React.
// Works with toast(type, payload).

import type { ToastType, ToastPayload } from './ToastContext';

type ToastBridge = (type: ToastType, payload?: ToastPayload) => void;

let _toast: ToastBridge | null = null;

export function setToast(fn: ToastBridge) {
	_toast = fn;
}

export function toast(type: ToastType, payload?: ToastPayload) {
	if (_toast) {
		_toast(type, payload);
	} else {
		// Optional: buffer or warn if called before provider mounts
		// console.warn('toast() called before ToastProvider mounted', { type, payload });
	}
}
