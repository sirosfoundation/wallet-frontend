// Copyright 2026 SIROS Foundation. BSD 2-Clause License.
import React, { useContext, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ReviewChoice, ReviewImage, ReviewItem, ReviewOption, ReviewScreen, ReviewSlot, ReviewText } from '@sirosfoundation/siros-wallet-core';
import { ArrowLeftRight, CircleAlert, FileCheck2, IdCard, Landmark, Shield, TriangleAlert } from 'lucide-react';
import type { CredentialRenderingInfo } from 'wallet-common';
import CredentialsContext from '@/context/CredentialsContext';
import { CardArt, Choice, Details, Linework, panel, Party, ReviewPage, ReviewRow, secondary } from './ReviewLayout';

type Props = {
	screen: ReviewScreen;
	onClose: (choice: ReviewChoice | null) => void;
};

const plain = (value: ReviewText) => typeof value === 'string' ? value : value?.text;

// The engine wraps display strings in Unicode direction isolates.
function displayString(value: ReviewItem['value']) {
	if (!value || (typeof value !== 'string' && !('text' in value))) return;
	return plain(value).replace(/^\u2068|\u2069$/g, '');
}

function readable(value?: ReviewText) {
	return !!displayString(value)?.trim();
}

// The core supplies half-open UTF-16 ranges. Split at every boundary to preserve overlapping styles.
function text(value: ReviewText) {
	if (value == null) return null;
	if (typeof value === 'string') return <bdi>{value}</bdi>;
	const { text, spans } = value;
	const edges = [...new Set([0, ...spans.flatMap(span => [span.start, span.end]), text.length])].sort((a, b) => a - b);
	const styles = { bold: 'font-bold', italic: 'italic', underline: 'underline' };
	return <bdi>{edges.slice(1).map((end, i) => {
		const start = edges[i];
		const active = spans.filter(span => span.start <= start && end <= span.end);
		return <span key={start} className={active.map(span => styles[span.style]).join(' ')}>{text.slice(start, end)}</span>;
	})}</bdi>;
}

function embedded(image?: ReviewImage) {
	if (image?.kind === 'embedded' && image.media.startsWith('image/') &&
		image.data.startsWith(`data:${image.media};base64,`)) return image.data;
}

// Only the positions on this exact review are returned. The wallet engine owns their mapping.
export default function WalletReview({ screen, onClose }: Props) {
	const { t } = useTranslation();
	const heading = useId();
	const { verifier, plans, ui_labels: labels } = screen;
	function begin(plan: number): ReviewChoice {
		return { plan, slots: plans[plan].slots.map(slot => slot.required && slot.options.length === 1 ? [0] : []) };
	}
	const [review, setReview] = useState(screen);
	const [closed, setClosed] = useState(false);
	const [choice, setChoice] = useState<ReviewChoice | null>(() => plans.length === 1 ? begin(0) : null);
	const [loaded, setLoaded] = useState(new Set<ReviewImage>());
	if (screen !== review) {
		setReview(screen);
		setClosed(false);
		setChoice(plans.length === 1 ? begin(0) : null);
		setLoaded(new Set());
		return null;
	}
	if (closed) return null;
	const plan = choice && plans[choice.plan];

	function display(value: ReviewItem['value'], label: ReviewText) {
		if (value == null) return null;
		if (typeof value === 'string' || 'text' in value) return text(value);
		const src = embedded(value);
		if (!src) return t('walletReview.unavailable', 'Image unavailable');
		return <img src={src} className="max-w-full" alt={typeof label === 'string' ? label : label?.text}
			onLoad={() => setLoaded(previous => new Set(previous).add(value))}
			onError={() => setLoaded(previous => {
				const next = new Set(previous);
				next.delete(value);
				return next;
			})} />;
	}

	function fields(items: ReviewItem[] = [], requester = false): React.ReactNode {
		if (!items?.length) return null;
		return <dl className="divide-y divide-lm-gray-300 dark:divide-dm-gray-700">
			{items.filter(Boolean).map(({ label, value, items }, index) => {
				if (!items?.length) return <ReviewRow key={index} label={displayString(label) === 'iban' ? 'IBAN' : text(label)}>
					{display(value, label)}
				</ReviewRow>;
				const child = items[0];
				if (value == null && items.length === 1 && child && !child.items?.length) {
					if (requester && child.id?.join('.') === 'registration.code' && displayString(label) === 'registration' && displayString(child.label) === 'code') {
						const finding = displayString(child.value);
						if (finding === 'unregistered' || finding === 'not_evaluated' || finding === 'over_request' || finding === 'intended_use_mismatch') {
							return <div key={index}>
								<dt className="sr-only">{text(label)} {text(child.label)}</dt>
								<dd><Hint value={t(`walletReview.registration.${finding}`)} /></dd>
							</div>;
						}
					}
					return <ReviewRow key={index} label={<>{text(label)} · {text(child.label)}</>}>{display(child.value, child.label)}</ReviewRow>;
				}
				return <div key={index} className="py-2">
					<dt className="text-sm font-semibold">{text(label)}</dt>
					<dd>{display(value, label)}<div className="mt-1 border-l-2 border-lm-gray-400 pl-3 dark:border-dm-gray-600">{fields(items)}</div></dd>
				</div>;
			})}
		</dl>;
	}

	function visible(items: ReviewItem[] = [], requireText = false): boolean {
		return items.every(item => {
			if (!readable(item?.label) || !visible(item.items)) return false;
			const { value, raw } = item;
			// PaSO Generic §3.1 renders a null payload as the label alone regardless of its type.
			if (value == null) return !requireText && raw == null;
			return typeof value === 'object' && 'kind' in value ? !requireText && loaded.has(value) : readable(value);
		});
	}

	// C3 binds one confirmation to one transaction. Never authorize several under a single button.
	const transactions = plan?.slots.flatMap((slot, i) => slot.transaction && choice.slots[i].length ? [slot.transaction] : []) ?? [];
	const actions = transactions.length === 1 ? transactions[0].ui_labels : labels;
	const complete = plan && readable(verifier.id) && visible(verifier.items)
		&& [actions.transaction_title, actions.affirmative_action_label, actions.denial_action_label].every(readable)
		&& transactions.length <= 1 && transactions.every(({ items, payment }) => visible(items)
			&& (payment ? visible([payment.counterparty, payment.amount], true) : items?.length > 0))
		&& plan.slots.every((slot, i) => choice.slots[i].every(index => {
			const { card, items, format } = slot.options[index];
			return readable(card.title) && !!items?.length && visible(items, format === 'zkp_req');
		}));
	const ready = complete && choice.slots.some(picks => picks.length > 0)
		&& plan.slots.every((slot, i) => !slot.required || choice.slots[i].length > 0);

	function choose(slot: number, picks: number[]) {
		setChoice({ plan: choice.plan, slots: choice.slots.map((previous, i) => i === slot ? picks : previous) });
	}

	function finish(answer: ReviewChoice | null) {
		setClosed(true);
		onClose(answer);
	}
	const decline = () => finish(null);
	const requester = verifier.domain || verifier.id;
	const actionTitle = readable(actions.transaction_title) ? actions.transaction_title : labels.transaction_title;
	return <ReviewPage title={text(actionTitle)} onDecline={decline} onAccept={() => ready && finish(choice)} disabled={!ready}
		decline={readable(actions.denial_action_label) ? text(actions.denial_action_label) : t('walletReview.cancel')}
		accept={readable(actions.affirmative_action_label) ? text(actions.affirmative_action_label) : t('walletReview.approve')}>
		<section className="space-y-2">
			<Party label={t('walletReview.recipient')} icon={embedded(verifier.icon)}>
				{verifier.name && <div>{text(verifier.name)}</div>}
				{requester === verifier.id ? <bdi>{requester}</bdi>
					: <Details summary={<bdi className="text-base font-semibold">{requester}</bdi>}><bdi>{verifier.id}</bdi></Details>}
			</Party>
			{verifier.client_name && <p className={secondary}>{t('walletReview.client')} · {text(verifier.client_name)}</p>}
			{fields(verifier.items, true)}
		</section>
		{labels.security_hint && <Hint value={labels.security_hint} />}
		{plans.length > 1 && <fieldset className="min-w-0">
			<legend className="mb-2 font-semibold">{t('walletReview.plan')}</legend>
			<div className={panel}>
				{plans.map(({ slots }, i) => <Choice key={i} type="radio" name={heading} checked={choice?.plan === i}
					onChange={() => setChoice(begin(i))}>
					{slots.map(({ transaction, options }, j) => {
						const Icon = transaction ? FileCheck2 : options.every(o => o.format === 'zkp_req') ? Shield : IdCard;
						const titles = [...new Set(options.map(o => displayString(o.card.title)))];
						return <span className="flex items-center gap-3 py-1" key={j}>
							<span className="grid size-10 shrink-0 place-items-center rounded-full bg-primary/10 text-primary dark:bg-white/10 dark:text-white">
								<Icon size={20} aria-hidden />
							</span>
							<span className="min-w-0">
								{transaction && <strong className="block font-semibold">{text(transaction.ui_labels.transaction_title)}</strong>}
								<bdi className={transaction ? secondary : 'font-semibold'}>{titles.join(' / ')}</bdi>
							</span>
						</span>;
					})}
				</Choice>)}
			</div>
		</fieldset>}

		{transactions.map(({ ui_labels, payment, items }, i) => <section key={i} className="space-y-3 whitespace-pre-wrap">
			{transactions.length > 1 && <h2 className="font-bold">{text(ui_labels.transaction_title)}</h2>}
			{payment && <dl className="relative overflow-hidden rounded-2xl bg-primary px-4 py-6 text-center text-white">
				<div className="absolute inset-0 opacity-15"><Linework /></div>
				<dt className="text-sm">{text(payment.amount?.label)}</dt>
				<dd className="my-1 text-[2.5rem] font-semibold leading-tight tracking-tight tabular-nums">{display(payment.amount?.value, payment.amount?.label)}</dd>
				<dt className="mt-3 text-sm">{text(payment.counterparty?.label)}</dt>
				<dd className="text-lg font-semibold">{display(payment.counterparty?.value, payment.counterparty?.label)}</dd>
			</dl>}
			{ui_labels.security_hint && <Hint value={ui_labels.security_hint} />}
			{!!items?.length && <div className="rounded-2xl bg-lm-gray-200 px-4 py-1 dark:bg-dm-gray-800">{fields(items)}</div>}
		</section>)}

		{plan?.slots.map((slot, i) => <Slot key={`${choice.plan}-${i}`} slot={slot} picks={choice.slots[i]}
			choose={picks => choose(i, picks)} fields={fields} />)}
		{plan && !complete && <p role="status" className="flex items-start gap-2 text-sm text-lm-red dark:text-dm-red-light">
			<TriangleAlert size={18} className="shrink-0" />{t('walletReview.incomplete')}
		</p>}
	</ReviewPage>;
}

function Hint({ value }: { value: ReviewText }) {
	return <p className="flex items-start gap-2 whitespace-pre-wrap rounded-xl bg-amber-50 p-3 text-sm font-medium text-amber-950 dark:bg-amber-950 dark:text-amber-100">
		<CircleAlert className="mt-0.5 shrink-0" size={17} />{text(value)}
	</p>;
}

function Slot({ slot, picks, choose, fields }: {
	slot: ReviewSlot;
	picks: number[];
	choose(picks: number[]): void;
	fields(items: ReviewItem[]): React.ReactNode;
}) {
	const { t } = useTranslation();
	const name = useId();
	const [switching, setSwitching] = useState(false);
	const { options, required, multiple, transaction } = slot;
	const fixed = required && options.length === 1;
	const toggle = multiple || (!required && options.length === 1);
	const canSwitch = !fixed && !toggle && picks.length === 1;
	const group = useRef<HTMLFieldSetElement>(null);
	const collapsed = canSwitch && !switching;
	const wasCollapsed = useRef(collapsed);
	useEffect(() => {
		if (wasCollapsed.current === collapsed) return;
		wasCollapsed.current = collapsed;
		group.current?.querySelector<HTMLElement>(collapsed ? 'button[aria-expanded]' : 'input:checked')?.focus();
	}, [collapsed]);
	const proof = picks.length ? options[picks[0]].format === 'zkp_req' : options.every(o => o.format === 'zkp_req');
	function title() {
		if (transaction && !picks.length) return text(transaction.ui_labels.transaction_title);
		if (switching) return t('switchCredentialPopup.alternativeCredentials');
		if (multiple && !fixed) return t('walletReview.many');
		if (!picks.length && options.length > 1) return t('walletReview.credential');
		return proof ? t('walletReview.proof') : t('walletReview.share');
	}

	function select(index: number) {
		if (!toggle) choose([index]);
		else if (picks.includes(index)) choose(picks.filter(k => k !== index));
		else choose([...picks, index]);
		setSwitching(false);
	}

	return <fieldset ref={group} className="min-w-0">
		<legend className="mb-2 w-full font-semibold">
			{title()}
			{!required && <span className={`ml-2 rounded-md bg-lm-gray-200 px-2 py-1 font-normal dark:bg-dm-gray-700 ${secondary}`}>{t('walletReview.optional')}</span>}
		</legend>
		<div className={panel}>
			{!required && !toggle && !collapsed && <Choice type="radio" name={name} checked={!picks.length} onChange={() => { choose([]); setSwitching(false); }}>
				{t('walletReview.omit')}
			</Choice>}
			{options.map((option, j) => {
				const checked = picks.includes(j);
				if (collapsed && !checked) return null;
				const duplicate = !checked && picks.some(index => options[index].credential_id === option.credential_id);
				const face = <Credential option={option} payment={!!transaction?.payment}
					showCopy={options.some(other => other !== option && displayString(other.card.title) === displayString(option.card.title))}
					suggested={!checked && slot.selected.includes(j)} />;
				return <div key={j}>
					{fixed || collapsed ? <div className="p-3" aria-live="polite">{face}</div>
						: <Choice type={toggle ? 'checkbox' : 'radio'} name={name} checked={checked}
							disabled={multiple && duplicate} onChange={() => select(j)}>{face}</Choice>}
					{checked && <div className="mx-3 border-t border-lm-gray-300 py-1 whitespace-pre-wrap dark:border-dm-gray-700">
						{option.card.description && <p className={`py-2 ${secondary}`}>{text(option.card.description)}</p>}
						{multiple && !fixed && option.format === 'zkp_req' && <h3 className="pt-2 text-sm font-medium">
							{t('walletReview.proof')}
						</h3>}
						{fields(option.items)}
					</div>}
				</div>;
			})}
			{canSwitch && <button type="button" aria-expanded={switching}
				aria-label={switching ? t('common.close') : t('presentCredentialsFlow.overview.switchCredentialAria', {
					name: plain(options[picks[0]].card.title), count: options.length,
				})} onClick={() => setSwitching(!switching)}
				className="flex w-full cursor-pointer items-center justify-center gap-2 p-3 text-sm font-semibold text-primary dark:text-white">
				<ArrowLeftRight size={16} aria-hidden />{switching ? t('common.close') : t('presentCredentialsFlow.overview.switchCredential')}
			</button>}
		</div>
	</fieldset>;
}

function Credential({ option, payment, showCopy, suggested }: {
	option: ReviewOption; payment: boolean; showCopy: boolean; suggested: boolean;
}) {
	const { t, i18n } = useTranslation();
	const { card, credential_id, format } = option;
	const stored = useContext(CredentialsContext)?.vcEntityList?.find(item => String(item.credentialId) === credential_id);
	const render = stored?.parsedCredential?.metadata?.credential?.rendering;
	const [brand, setBrand] = useState<CredentialRenderingInfo | null>(null);
	useEffect(() => {
		let active = true;
		setBrand(null);
		render?.([...i18n.languages]).then(value => {
			if (active) setBrand(value);
		}).catch(() => { /* Keep the fallback artwork. */ });
		return () => { active = false; };
	}, [render, i18n.languages]);

	return <span className="flex items-center gap-3">
		<CardArt icon={payment ? Landmark : format === 'zkp_req' ? Shield : IdCard}
			foreground={card.text_color || brand?.textColor} background={card.background_color || brand?.backgroundColor} logo={embedded(card.icon) || brand?.logo} />
		<span className="min-w-0">
			<strong className="block font-semibold">{text(card.title)}</strong>
			{card.subtitle && <span className="block text-[13px] leading-5 text-lm-gray-800 dark:text-dm-gray-300">{text(card.subtitle)}</span>}
			{showCopy && <span className={`block ${secondary}`}>{t('walletReview.copy')} · <bdi>{credential_id}</bdi></span>}
			{suggested && <span className="text-sm text-primary dark:text-dm-gray-200">{t('walletReview.suggested')}</span>}
		</span>
	</span>;
}
