import { useId, useState, type ReactNode } from 'react';
import { IdCardIcon, ShieldCheckIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { ReviewItem, ReviewOption, ReviewSlot } from '@sirosfoundation/siros-wallet-core';
import Button from '@/components/Buttons/Button';
import { SwitchCredentialPopup } from '@/components/Popups/SwitchCredentialPopup';
import { plain, text, useCardDisplay } from './ReviewDetails';

type CredentialSlotProps = {
	slot: ReviewSlot;
	picks: number[];
	choose(picks: number[]): void;
	fields(items: ReviewItem[]): ReactNode;
};

export function CredentialSlot({ slot, picks, choose, fields }: CredentialSlotProps) {
	const { t } = useTranslation();
	const name = useId();
	const [switching, setSwitching] = useState(false);
	const { options, required, multiple } = slot;
	const selected = options[picks[0]];
	const single = !multiple && selected;
	const canSwitch = single && options.length > 1;

	function toggle(index: number) {
		if (picks.includes(index)) choose(picks.filter(i => i !== index));
		else choose(multiple ? [...picks, index] : [index]);
	}

	return (
		<fieldset className="min-w-0 border border-lm-gray-700 dark:border-dm-gray-400 rounded-md p-4 flex flex-col gap-4">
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
									checked={checked} disabled={multiple && duplicate} onChange={() => toggle(i)} />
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
			{canSwitch && (
				<div className="px-4 pt-4 pb-1 -mx-4 border-t border-t-lm-gray-600 dark:border-t-dm-gray-400">
					<Button
						variant="link"
						linkClassName="flex items-center gap-1"
						ariaLabel={t('presentCredentialsFlow.overview.switchCredentialAria', {
							name: plain(selected.card.title),
							count: options.length,
						})}
						onClick={() => setSwitching(true)}
					>
						{t('presentCredentialsFlow.overview.switchCredential')}
						<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" strokeWidth={2} className="w-6 h-6" aria-hidden="true">
							<rect x="4" y="4" width="19" height="14" rx="2" fill="transparent" className="stroke-lm-gray-700 dark:stroke-dm-gray-300" />
							<rect x="2" y="7" width="19" height="14" rx="2" className="fill-lm-gray-700 dark:fill-dm-gray-300" />
							<text x="11" y="18" textAnchor="middle" fontSize="12" fontWeight="600" className="fill-white dark:fill-black">
								{options.length - 1}
							</text>
						</svg>
					</Button>
				</div>
			)}
			{switching && <SwitchCredentialPopup
				options={options}
				selected={picks[0]}
				onClose={() => setSwitching(false)}
				selectCredential={index => choose([index])}
			/>}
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
