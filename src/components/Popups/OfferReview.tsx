// Copyright 2026 SIROS Foundation. BSD 2-Clause License.
import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { OfferReview as Offer } from '@/lib/wallet-core/issue';
import { CardArt, Choice, Details, panel, ReviewPage, Party } from './ReviewLayout';

export type OfferPrompt = Offer & { close(ids: string[] | null): void };

export default function OfferReview({ issuer, configurations, close }: OfferPrompt) {
	const { t } = useTranslation();
	const single = configurations.length === 1;
	const [selected, setSelected] = useState(() => single ? [configurations[0].id] : []);
	const cards = configurations.map(({ id, display, format, vct, doc_type }) => {
		const meta = display && typeof display === 'object' && !Array.isArray(display) ? display : {};
		const name = typeof meta.name === 'string' && meta.name.trim() ? meta.name : id;
		const background = typeof meta.background_color === 'string' ? meta.background_color : undefined;
		const foreground = typeof meta.text_color === 'string' ? meta.text_color : undefined;
		const logo = meta.logo && typeof meta.logo === 'object' && 'uri' in meta.logo && typeof meta.logo.uri === 'string'
			? meta.logo.uri : undefined;
		return { id, name, background, foreground, logo, type: format === 'mso_mdoc' ? doc_type : vct };
	});

	return <ReviewPage title={t('issuance.addToWallet')} accept={t('common.continue')} decline={t('common.cancel')}
		acceptId="accept-issuance" declineId="decline-issuance" disabled={!selected.length}
		onAccept={() => close(selected)} onDecline={() => close(null)}>
		<Party label={t('issuance.issuedBy')}><bdi>{issuer}</bdi></Party>
		<div className="space-y-3">
			{cards.map(({ id, name, background, foreground, logo, type }) => {
				const ambiguous = cards.some(other => other.id !== id && other.name === name);
				const face = <span className="flex items-center gap-3">
					<CardArt background={background} foreground={foreground} logo={logo} />
					<span className="min-w-0">
						<bdi className="block font-semibold">{name}</bdi>
						{ambiguous && <bdi className="block text-sm">{id}</bdi>}
					</span>
				</span>;
				return <div key={id} className={panel}>
					{single ? <div className="p-3">{face}</div>
						: <Choice type="checkbox" checked={selected.includes(id)}
							onChange={event => setSelected(event.target.checked ? [...selected, id] : selected.filter(item => item !== id))}>
							{face}
						</Choice>}
					{(type || (name !== id && !ambiguous)) && <div className="px-4 py-2.5">
						<Details summary={t('pendingTransactions.view')}>
							<bdi className="block">{type}</bdi>
							{name !== id && !ambiguous && <bdi>{id}</bdi>}
						</Details>
					</div>}
				</div>;
			})}
		</div>
	</ReviewPage>;
}
