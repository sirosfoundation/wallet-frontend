// Copyright 2026 SIROS Foundation. BSD 2-Clause License.
import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { OfferReview as Offer } from '@/lib/wallet-core/issue';
import PopupLayout from './PopupLayout';
import Button from '../Buttons/Button';

export type OfferPrompt = Offer & { close(ids: string[] | null): void };

export default function OfferReview({ issuer, configurations, close }: OfferPrompt) {
	const { t } = useTranslation();
	const single = configurations.length === 1;
	const [selected, setSelected] = useState(() => single ? [configurations[0].id] : []);
	const cancel = () => close(null);
	return <PopupLayout isOpen onClose={cancel} ariaLabelledBy="wallet-offer">
		<h2 id="wallet-offer" className="text-lg font-bold">{t('issuance.addToWallet', 'Add to wallet?')}</h2>
		<p className="my-3 break-all">{t('issuance.issuedBy', 'Issued by')} <bdi>{issuer}</bdi></p>
		{configurations.map(({ id, display, format, vct, doc_type }) => {
			const name = display && typeof display === 'object' && 'name' in display && typeof display.name === 'string'
				? display.name : id;
			return <label key={id} className="my-2 flex gap-2 break-all">
				{!single && <input type="checkbox" checked={selected.includes(id)}
					onChange={event => setSelected(event.target.checked ? [...selected, id] : selected.filter(item => item !== id))} />}
				<span><bdi className="font-bold">{name}</bdi><br /><bdi>{format === 'mso_mdoc' ? doc_type : vct}</bdi>
					{!single && name !== id && <><br /><bdi>{id}</bdi></>}</span>
			</label>;
		})}
		<div className="mt-4 flex justify-end gap-2">
			<Button id="decline-issuance" onClick={cancel}>{t('common.cancel', 'Cancel')}</Button>
			<Button id="accept-issuance" variant="primary" disabled={!selected.length} onClick={() => close(selected)}>
				{t('common.continue', 'Continue')}
			</Button>
		</div>
	</PopupLayout>;
}
