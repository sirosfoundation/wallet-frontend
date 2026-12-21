// Copyright 2026 SIROS Foundation. BSD 2-Clause License.
import React, { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ReviewChoice, ReviewImage, ReviewItem, ReviewScreen, ReviewText } from '@sirosfoundation/siros-wallet-core';
import Button from '../Buttons/Button';
import PopupLayout from './PopupLayout';

type Props = {
	screen: ReviewScreen;
	onClose: (choice: ReviewChoice | null) => void;
};

function readable(value?: ReviewText) {
	return !!(typeof value === 'string' ? value : value?.text)?.trim();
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

function embedded(image: ReviewImage) {
	if (image.kind === 'embedded' && image.media.startsWith('image/') &&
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

	function fields(items: ReviewItem[] = []): React.ReactNode {
		if (!items?.length) return null;
		return <dl className="space-y-2 border-l-2 border-lm-gray-300 dark:border-dm-gray-600 pl-3">
			{items.filter(Boolean).map(({ label, value, items }, index) => <div key={index}>
				<dt className="text-sm text-lm-gray-700 dark:text-dm-gray-200">{text(label)}</dt>
				<dd className="font-medium">{display(value, label)}{fields(items)}</dd>
			</div>)}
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
	return <PopupLayout isOpen onClose={decline} ariaLabelledBy={heading}>
		<div className="space-y-4 whitespace-pre-wrap [overflow-wrap:anywhere] text-lm-gray-900 dark:text-dm-gray-50">
			<h2 id={heading} className="text-xl font-bold">{text(labels.transaction_title)}</h2>
			<section className="space-y-1">
				<h3 className="text-sm">{t('walletReview.recipient', 'Requested by')}</h3>
				{verifier.name && <p className="font-semibold">{text(verifier.name)}</p>}
				<p className="font-semibold"><bdi>{verifier.id}</bdi></p>
				{verifier.domain && <p><bdi>{verifier.domain}</bdi></p>}
				{verifier.client_name && <p>{t('walletReview.client', 'Name provided by the requester')} · {text(verifier.client_name)}</p>}
				{fields(verifier.items)}
			</section>
			{labels.security_hint && <p>{text(labels.security_hint)}</p>}

			{plans.length > 1 && <fieldset className="space-y-2">
				<legend className="font-semibold">{t('walletReview.plan', 'Choose how to respond')}</legend>
				{plans.map(({ slots }, i) => <label key={i} className="flex items-start gap-2">
					<input type="radio" name={heading} checked={choice?.plan === i} onChange={() => setChoice(begin(i))} />
					<span>{t('walletReview.option', { defaultValue: 'Option {{number}}', number: i + 1 })}
						{slots.map((slot, j) => <span className="block text-sm" key={j}>
							{text(slot.transaction?.ui_labels.transaction_title ?? slot.options[0].card.title)}
						</span>)}
					</span>
				</label>)}
			</fieldset>}

			{plan?.slots.map((slot, i) => {
				const picks = choice.slots[i];
				const fixed = slot.required && slot.options.length === 1;
				const name = `${heading}-${i}`;
				return <fieldset key={name} className="space-y-2 min-w-0">
					<legend className="font-semibold">
						{slot.multiple ? t('walletReview.many', 'Choose one or more credentials')
							: t('walletReview.credential', 'Credential')}
						{!slot.required && <> · {t('walletReview.optional', 'Optional')}</>}
					</legend>
					{!slot.required && !slot.multiple && <label className="flex gap-2">
						<input type="radio" name={name} checked={!picks.length} onChange={() => choose(i, [])} />
						{t('walletReview.omit', 'Leave out')}
					</label>}
					{slot.options.map(({ card, credential_id, format, items }, j) => {
						const checked = picks.includes(j);
						const duplicate = !checked && picks.some(index => slot.options[index].credential_id === credential_id);
						return <div key={j} className={`space-y-2 rounded-lg border p-3 ${checked ? 'border-primary' : 'border-lm-gray-400 dark:border-dm-gray-600'}`}>
							<label className="flex items-start gap-2">
								{!fixed && <input type={slot.multiple ? 'checkbox' : 'radio'} name={name}
									checked={checked} disabled={slot.multiple && duplicate}
									onChange={() => choose(i, !slot.multiple ? [j] : checked ? picks.filter(k => k !== j) : [...picks, j])} />}
								<span>
									<strong>{text(card.title)}</strong>
									{card.subtitle && <span className="block">{text(card.subtitle)}</span>}
									<span className="block text-sm">{t('walletReview.copy', 'Wallet copy')} · <bdi>{credential_id}</bdi></span>
									{!fixed && slot.selected.includes(j) && <span className="text-sm">{t('walletReview.suggested', 'Suggested')}</span>}
								</span>
							</label>
							{checked && <>
								{card.description && <p className="text-sm">{text(card.description)}</p>}
								<p className="font-semibold">{format === 'zkp_req'
									? t('walletReview.proof', 'What you will prove')
									: t('walletReview.share', 'What you will share')}</p>
								{fields(items)}
							</>}
						</div>;
					})}
				</fieldset>;
			})}
			{transactions.map(({ ui_labels, payment, items }, i) => <section key={i} className="space-y-3">
				<h3 className="text-lg font-bold">{text(ui_labels.transaction_title)}</h3>
				{payment && fields([payment.counterparty, payment.amount])}
				{ui_labels.security_hint && <p className="font-semibold">{text(ui_labels.security_hint)}</p>}
				{fields(items)}
			</section>)}
			{plan && !complete && <p role="status">{t('walletReview.incomplete', 'The request cannot be approved until all details can be shown together.')}</p>}
			<div className="flex flex-wrap justify-end gap-2">
				<Button onClick={decline}>{readable(actions.denial_action_label) ? text(actions.denial_action_label) : t('walletReview.cancel', 'Cancel')}</Button>
				<Button variant="primary" disabled={!ready} onClick={() => ready && finish(choice)}>
					{readable(actions.affirmative_action_label) ? text(actions.affirmative_action_label) : t('walletReview.approve', 'Approve')}
				</Button>
			</div>
		</div>
	</PopupLayout>;
}
