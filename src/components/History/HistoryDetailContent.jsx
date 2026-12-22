// External libraries
import React from 'react';
import { useTranslation } from 'react-i18next';

// Components
import Slider from '../Shared/Slider';
import CredentialImage from '../Credentials/CredentialImage';
import CredentialInfo from '../Credentials/CredentialInfo';

import useScreenType from '../../hooks/useScreenType';

import { formatDate } from 'wallet-common';
import { prettyDomain } from '@/lib/utils';
import { BookCheck, IdCard, Shield } from 'lucide-react';
import { CardArt, panel, ReviewRow, secondary } from '../Popups/ReviewLayout';

const HistoryDetailContent = ({ historyItem }) => {
	const [currentSlide, setCurrentSlide] = React.useState(1);
	const screenType = useScreenType();
	const { t } = useTranslation();
	const credentials = historyItem.filter(item => !item.cards);

	const renderSlideContent = (vcEntity, index) => (
		<div
			key={index}
			className="relative rounded-xl w-full transition-shadow shadow-md hover:shadow-lg"
		>
			<CredentialImage vcEntity={vcEntity} showRibbon={false} className="w-full h-full rounded-xl" />
		</div>
	);

	return (
		<div className="py-2 w-full">
			<div className='flex items-center gap-2 px-2 mb-4'>
				<BookCheck size={40} className="text-white bg-primary p-2 rounded-md shrink-0" />
				<div>
					<p className='font-bold text-lm-gray-900 dark:text-dm-gray-100'>{prettyDomain(historyItem[0].presentation.audience)} </p>
					<p className='text-sm text-lm-gray-800 dark:text-dm-gray-200'>{formatDate(historyItem[0].presentation.presentationTimestampSeconds)}</p>
				</div>
			</div>
			{historyItem.flatMap(item => item.cards ?? []).map(({ title, proof, fields }, index) => (
				<section key={index} className={`${panel} mb-4 px-4 [overflow-wrap:anywhere]`}>
					<div className="flex items-center gap-3 py-4">
						<CardArt icon={proof ? Shield : IdCard} />
						<div className="min-w-0">
							<h3 className="font-semibold"><bdi>{title}</bdi></h3>
							<p className={secondary}>{proof ? t('history.proved') : t('history.shared')}</p>
						</div>
					</div>
					<dl className="divide-y divide-lm-gray-300 py-1 dark:divide-dm-gray-700">
						{fields.map(({ label, value }, i) => <ReviewRow key={i} label={<bdi>{label}</bdi>}>
							{value !== undefined ? <bdi>{value}</bdi> : null}
						</ReviewRow>)}
					</dl>
				</section>
			))}
			{credentials.length > 0 && (
				<Slider
					items={credentials}
					renderSlideContent={renderSlideContent}
					onSlideChange={(currentIndex) => setCurrentSlide(currentIndex + 1)}
					className='px-2'
				/>
			)}

			{/* Render details of the currently selected credential */}
			{credentials[currentSlide - 1] && (
				<div className={`pt-5 ${screenType !== 'mobile' ? 'overflow-y-auto items-center custom-scrollbar max-h-[30vh]' : ''} `}>
					<CredentialInfo parsedCredential={credentials[currentSlide - 1].parsedCredential} />
				</div>
			)}
		</div>
	);
};

export default HistoryDetailContent;
