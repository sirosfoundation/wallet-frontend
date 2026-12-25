import React, { useContext, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ReviewImage, ReviewItem, ReviewOption, ReviewText } from '@sirosfoundation/siros-wallet-core';
import { imageSource, registrationFinding, reviewLabel, reviewText } from '@sirosfoundation/siros-wallet-core/review.js';
import { CircleAlert } from 'lucide-react';
import type { CredentialRenderingInfo } from 'wallet-common';
import CredentialsContext from '@/context/CredentialsContext';

// The core supplies half-open UTF-16 ranges. Split at every boundary to preserve overlapping styles.
export function text(value: ReviewText) {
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

// The engine's card is authoritative. A locally stored credential can supply missing artwork.
export function useCardDisplay(option: ReviewOption, options: ReviewOption[]) {
	const { t, i18n } = useTranslation();
	const { card, credential_id } = option;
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

	const logo = imageSource(card.icon) || brand?.logo;
	const sameTitle = options.filter(other => reviewLabel(other.card.title) === reviewLabel(card.title));
	const variants = sameTitle.filter(other => other.credential_id === credential_id);
	const suffix = variants.length > 1 ? ` (${variants.indexOf(option) + 1})` : '';
	const copy = sameTitle.length > 1 ? `${t('presentCredentialsFlow.overview.copy')} · ${credential_id}${suffix}` : undefined;
	return {
		name: [reviewText(card.title), copy].filter(Boolean).join(' · '),
		copy,
		issuer: card.subtitle && reviewText(card.subtitle),
		backgroundColor: card.background_color || brand?.backgroundColor,
		textColor: card.text_color || brand?.textColor,
		logo: logo && /^data:image\/(png|jpeg|webp|svg\+xml);base64,/i.test(logo) ? logo : undefined,
	};
}

export function Hint({ value }: { value: ReviewText }) {
	return <p className="flex items-start gap-2 whitespace-pre-wrap rounded-xl bg-amber-50 p-3 text-sm font-medium text-amber-950 dark:bg-amber-950 dark:text-amber-100">
		<CircleAlert className="mt-0.5 shrink-0" size={17} />{text(value)}
	</p>;
}

// An image is part of the disclosure. A placeholder or a failed decode cannot count as consent.
export function useReviewDetails(image: (value: ReviewImage, loaded: boolean) => void) {
	const { t } = useTranslation();

	function display(value: ReviewItem['value'], label: ReviewText) {
		if (value == null) return null;
		if (typeof value === 'string' || 'text' in value) return text(value);
		const src = imageSource(value);
		if (!src) return t('presentCredentialsFlow.overview.unavailable');
		return <img src={src} className="max-w-full" alt={reviewText(label)}
			onLoad={() => image(value, true)} onError={() => image(value, false)} />;
	}

	function fields(items: ReviewItem[] = [], requester = false): React.ReactNode {
		if (!items?.length) return null;
		return <dl className="whitespace-pre-wrap wrap-break-word">
			{items.map((item, index) => {
				const { label, value, items: children } = item;
				const finding = requester && registrationFinding(item);
				if (finding) return <div key={index}>
					<dt className="sr-only">{t('presentCredentialsFlow.overview.requester')}</dt>
					<dd><Hint value={t(`presentCredentialsFlow.overview.registration.${finding}`)} /></dd>
				</div>;
				return <React.Fragment key={index}>
					<dt className="font-bold not-first:mt-2 not-first:pt-2">{reviewLabel(label) === 'iban' ? 'IBAN' : text(label)}</dt>
					<dd className="mt-2 wrap-break-word">
						{display(value, label)}
						{!!children?.length && <div className="border-l-2 border-lm-gray-400 pl-3 dark:border-dm-gray-600">{fields(children)}</div>}
					</dd>
				</React.Fragment>;
			})}
		</dl>;
	}

	return { fields, display };
}
