import { useId, type ReactNode } from 'react';
import { IdCardIcon, ShieldCheckIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { ReviewItem, ReviewOption, ReviewSlot } from '@sirosfoundation/siros-wallet-core';
import { text, useCardDisplay } from './ReviewDetails';

type CredentialSlotProps = {
	slot: ReviewSlot;
	picks: number[];
	choose(index: number): void;
	fields(items: ReviewItem[]): ReactNode;
};

export function CredentialSlot({ slot, picks, choose, fields }: CredentialSlotProps) {
	const { t } = useTranslation();
	const name = useId();
	const { options, required, multiple } = slot;
	const single = !multiple && picks.length === 1;
	return (
		<fieldset className="min-w-0 flex flex-col gap-4">
			{(!required || !single) && (
				<legend className="px-1 text-sm font-bold">
					{!single && t(multiple ? 'presentCredentialsFlow.overview.many' : 'presentCredentialsFlow.overview.credential')}
					{!required && <span className="ml-1">{t('presentCredentialsFlow.overview.optional')}</span>}
				</legend>
			)}
			{options.map((option, i) => {
				const checked = picks.includes(i);
				if (single && !checked) return null;
				const duplicate = !checked && picks.some(index => options[index]?.credential_id === option.credential_id);
				const header = <CredentialHeader option={option} options={options} />;
				return (
					<div key={i} className="space-y-4">
						{single && required ? header : (
							<label className="flex items-center gap-2 cursor-pointer">
								<input type={multiple || !required ? 'checkbox' : 'radio'} name={name}
									checked={checked} disabled={multiple && duplicate} onChange={() => choose(i)} />
								{header}
							</label>
						)}
						{checked && <>
							{option.card.description && <p className="whitespace-pre-wrap">{text(option.card.description)}</p>}
							{option.format === 'zkp_req' ? (
								<section className="rounded-md bg-lm-gray-200 dark:bg-dm-gray-800 p-3">
									<h3 className="mb-2 flex items-center gap-2 font-semibold">
										<ShieldCheckIcon size={20} aria-hidden />{t('presentCredentialsFlow.overview.proof')}
									</h3>
									{fields(option.items)}
								</section>
							) : fields(option.items)}
						</>}
					</div>
				);
			})}
		</fieldset>
	);
}

function CredentialHeader({ option, options }: { option: ReviewOption; options: ReviewOption[] }) {
	const { card } = option;
	const display = useCardDisplay(option, options);
	return (
		<span className="flex-1 px-3 py-1 rounded-md flex justify-between items-center bg-primary text-white wrap-break-word"
			style={{ backgroundColor: display.backgroundColor, color: display.textColor }}>
			<span className="min-w-0" aria-live="polite" aria-atomic="true">
				<strong className="block font-bold">{text(card.title)}</strong>
				{card.subtitle && <span className="block text-sm">{text(card.subtitle)}</span>}
				{display.copy && <span className="block text-sm"><bdi>{display.copy}</bdi></span>}
			</span>
			{display.logo ? (
				<img className="max-h-8 max-w-8" src={display.logo} alt="" />
			) : (
				<IdCardIcon size={24} aria-hidden="true" />
			)}
		</span>
	);
}
