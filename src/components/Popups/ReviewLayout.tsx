// Copyright 2026 SIROS Foundation. BSD 2-Clause License.
import React, { useContext, useId, type ReactNode } from 'react';
import Modal from 'react-modal';
import { Check, ChevronDown, Globe, IdCard, type LucideIcon } from 'lucide-react';
import SessionContext from '@/context/SessionContext';
import Button from '../Buttons/Button';
import Header from '../Layout/Header';
import { H1 } from '../Shared/Heading';

type PageProps = {
	title: ReactNode;
	icon?: LucideIcon;
	children: ReactNode;
	accept: ReactNode;
	decline: ReactNode;
	onAccept(): void;
	onDecline(): void;
	disabled?: boolean;
	acceptId?: string;
	declineId?: string;
};

export function ReviewPage({ title, icon: Icon, children, accept, decline, onAccept, onDecline, disabled, acceptId, declineId }: PageProps) {
	const session = useContext(SessionContext).api?.getSession?.();
	const heading = useId();
	return <Modal isOpen aria={{ labelledby: heading }} onRequestClose={onDecline}
		shouldCloseOnOverlayClick={false} bodyOpenClassName="overflow-hidden"
		overlayClassName="fixed inset-0 z-50 overflow-y-auto scroll-pb-28 bg-lm-gray-200 dark:bg-dm-gray-950 sm:p-8"
		className="m-auto flex min-h-dvh w-full sm:max-w-[520px] shrink-0 flex-col bg-lm-gray-100 text-lm-gray-900 outline-none sm:min-h-0 sm:rounded-3xl sm:shadow-xl sm:shadow-black/10 dark:bg-dm-gray-900 dark:text-dm-gray-100 [overflow-wrap:anywhere]">
		<div className="px-2 pt-[env(safe-area-inset-top)] sm:px-5 sm:pt-1 [&_header]:gap-3 [&_header>div:first-child]:min-w-0 [&_header>div:first-child_span]:text-ellipsis [&_header>div:last-child]:shrink-0 [&_header>div:last-child]:max-w-[60%]">
			<Header sticky={false} alwaysVisible username={session?.displayName || session?.username} />
		</div>
		<div className={`flex-1 space-y-5 px-5 py-5 sm:p-7 ${Icon ? 'flex flex-col items-center justify-center text-center sm:py-12' : ''}`}>
			{Icon && <div className="grid size-20 place-items-center rounded-full bg-primary/10 text-primary dark:bg-white/10 dark:text-white">
				<Icon size={34} aria-hidden />
			</div>}
			<H1 hr={false} heading={<span id={heading}>{title}</span>} />
			{children}
		</div>
		<footer className="sticky bottom-0 flex flex-wrap gap-3 border-t border-lm-gray-300 bg-lm-gray-100 px-5 pt-4 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:rounded-b-3xl sm:px-8 sm:pb-7 dark:border-dm-gray-700 dark:bg-dm-gray-900">
			<Button variant="outline" id={declineId} size="lg" additionalClassName="grow min-h-12" onClick={onDecline}>{decline}</Button>
			<Button variant="primary" id={acceptId} size="lg" additionalClassName="grow-[2] min-h-12" disabled={disabled} onClick={onAccept}>{accept}</Button>
		</footer>
	</Modal>;
}

export function Choice({ children, ...input }: React.InputHTMLAttributes<HTMLInputElement>) {
	return <label className="relative flex cursor-pointer items-center gap-3 rounded-xl p-3 has-focus-visible:ring-2 has-focus-visible:ring-brand-light has-checked:bg-primary/5 dark:has-checked:bg-white/5 has-disabled:cursor-default has-disabled:opacity-50 hover:bg-primary/5 dark:hover:bg-white/5">
		<span className="min-w-0 flex-1">{children}</span>
		<input {...input} className="peer absolute inset-0 size-full cursor-pointer opacity-0 disabled:cursor-default" />
		<span aria-hidden className={`grid size-5 shrink-0 place-items-center border border-lm-gray-600 text-transparent peer-checked:border-primary peer-checked:bg-primary peer-checked:text-white dark:border-dm-gray-400 dark:peer-checked:border-brand-light dark:peer-checked:bg-brand-light ${input.type === 'checkbox' ? 'rounded-md' : 'rounded-full'}`}>
			<Check strokeWidth={3} size={14} />
		</span>
	</label>;
}

export function Details({ summary, children }: { summary: ReactNode; children: ReactNode }) {
	return <details className="group text-sm">
		<summary className="flex cursor-pointer list-none items-center gap-1 font-medium text-primary dark:text-dm-gray-100">
			{summary}<ChevronDown size={16} aria-hidden className="shrink-0 group-open:rotate-180" />
		</summary>
		<div className="mt-2 text-sm text-lm-gray-800 dark:text-dm-gray-300">{children}</div>
	</details>;
}

export const panel = 'divide-y divide-lm-gray-300 rounded-2xl border border-lm-gray-400 dark:divide-dm-gray-700 dark:border-dm-gray-600';
export const secondary = 'text-sm text-lm-gray-800 dark:text-dm-gray-300';

export function Linework() {
	return <svg aria-hidden className="pointer-events-none absolute inset-0 size-full" viewBox="0 0 360 144" preserveAspectRatio="none" fill="none" stroke="currentColor">
		{Array.from({ length: 14 }, (_, i) =>
			<path key={i} d={`M-12 ${24 + 7*i} C84 ${4*i} 48 ${250 - 3*i} 224 ${132 + 6*i} S320 ${31 + 9*i} 388 ${16 + 4*i}`} />)}
	</svg>;
}

// Decorative artwork never identifies a credential or initiates a network request.
export function CardArt({ logo, background, foreground, icon: Icon = IdCard }: { logo?: string; background?: string; foreground?: string; icon?: LucideIcon }) {
	return <span aria-hidden className="relative grid h-10 w-16 shrink-0 place-items-center overflow-hidden rounded-lg bg-primary text-white shadow-sm"
		style={{ backgroundColor: background, color: foreground }}>
		<span className="opacity-40"><Linework /></span>
		{logo && /^data:image\/(png|jpeg|webp|svg\+xml);base64,/i.test(logo)
			? <img src={logo} className="absolute max-h-8 max-w-14 object-contain" alt="" />
			: <><Icon className="absolute left-2 top-1.5" size={18} />
				<span className="absolute bottom-2 left-2 h-0.5 w-7 rounded-full bg-current opacity-65" /></>}
	</span>;
}

export function ReviewRow({ label, children }: { label: ReactNode; children?: ReactNode }) {
	return <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 py-2 text-sm">
		<dt className="text-lm-gray-800 dark:text-dm-gray-300">{label}</dt>
		{children != null && <dd className="min-w-0 font-semibold tabular-nums">{children}</dd>}
	</div>;
}

export function Party({ label, children, icon }: { label: ReactNode; children: ReactNode; icon?: string }) {
	return <div className="flex items-center gap-3">
		<div className="grid size-10 shrink-0 place-items-center rounded-full bg-primary/10 text-primary dark:bg-white/10 dark:text-white">
			{icon ? <img className="max-h-8 max-w-8" src={icon} alt="" /> : <Globe size={21} aria-hidden />}
		</div>
		<div className="min-w-0 font-semibold">
			<div className={`font-normal ${secondary}`}>{label}</div>
			{children}
		</div>
	</div>;
}
