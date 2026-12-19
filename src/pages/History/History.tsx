// External libraries
import React from 'react';
import { useTranslation } from 'react-i18next';

// Hooks
import useFetchPresentations from '../../hooks/useFetchPresentations';

// Components
import { H1 } from '../../components/Shared/Heading';
import HistoryList from '../../components/History/HistoryList';
import PageDescription from '../../components/Shared/PageDescription';

const History = () => {
	const history = useFetchPresentations();

	const { t } = useTranslation();

	return (
		<div className="px-6 sm:px-12 w-full">
			<H1 heading={t('common.navItemHistory')} />
			<PageDescription description={t('pageHistory.description')} />

			{history.length === 0 ? (
				<p className="text-lm-gray-800 dark:text-dm-gray-200 mt-4">
					{t('pageHistory.noFound')}
				</p>
			) : (
				<HistoryList history={history}/>
			)}
		</div>
	);
};

export default History;
