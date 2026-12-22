import { type FC, useId } from 'react';
import { useTranslation } from 'react-i18next';
import PopupLayout from './PopupLayout';
import type { ReviewOption } from '@sirosfoundation/siros-wallet-core';
import { useCardDisplay } from '../flows/PresentCredentialsFlow/ReviewDetails';
import Button from '../Buttons/Button';
import { CredentialTypeCard } from '../Credentials/CredentialTypeCard';

type SwitchCredentialPopupProps = {
	options: ReviewOption[];
	selected: number;
	onClose: () => void;
	selectCredential: (index: number) => void;
};

const OptionCard = ({ option, options, onClick }: { option: ReviewOption; options: ReviewOption[]; onClick?: () => void }) => (
	<CredentialTypeCard display={useCardDisplay(option, options)} onClick={onClick} />
);

export const SwitchCredentialPopup: FC<SwitchCredentialPopupProps> = ({
	options,
	selected,
	onClose,
	selectCredential,
}) => {
	const { t } = useTranslation();
	const headingId = useId();

	return (
		<PopupLayout
			isOpen
			onClose={onClose}
			ariaLabelledBy={headingId}
		>
			<div className="flex items-start justify-between mb-2">
				<h2 id={headingId} className={`text-lg font-bold flex items-center`}>
					{t('switchCredentialPopup.title')}
				</h2>
				<Button
					square={true}
					variant="invisible"
					ariaLabel={t('switchCredentialPopup.close')}
					onClick={onClose}
				>
					<svg className="w-3 h-3" aria-hidden="true" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 14 14">
						<path stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="m1 1 6 6m0 0 6 6M7 7l6-6M7 7l-6 6" />
					</svg>
				</Button>
			</div>
			<p className="mb-6">{t('switchCredentialPopup.description')}</p>
			<h3 className="mb-2 font-semibold">{t('switchCredentialPopup.selectedCredential')}</h3>
			<OptionCard option={options[selected]} options={options} />
			<hr className="my-2 border-t border-lm-gray-400 dark:border-dm-gray-600" />
			<h3 className="mt-4 mb-2 font-semibold">{t('switchCredentialPopup.alternativeCredentials')}</h3>
			<ul className="space-y-2">
				{options.map((option, index) => index !== selected && (
					<li key={index}>
						<OptionCard
							option={option}
							options={options}
							onClick={() => {
								selectCredential(index);
								onClose();
							}}
						/>
					</li>
				))}
			</ul>
		</PopupLayout>
	);
};
