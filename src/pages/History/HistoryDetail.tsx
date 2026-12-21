// External libraries
import React, { useContext } from 'react';
import { useParams, useNavigate } from 'react-router';
import { useTranslation } from 'react-i18next';

// Contexts
import SessionContext from '@/context/SessionContext';

// Hooks
import useFetchPresentations from '@/hooks/useFetchPresentations';

// Components
import HistoryDetailContent from '@/components/History/HistoryDetailContent';
import { H1 } from '@/components/Shared/Heading';
import { ArrowLeft } from 'lucide-react';

const HistoryDetail = () => {
	const { transactionId } = useParams();
	const { keystore } = useContext(SessionContext);
	const history = useFetchPresentations(keystore, null, transactionId);
	const navigate = useNavigate();

	const selectedHistoryItem = history[transactionId] ?? [];
	const { t } = useTranslation();

	return (
			<div className="px-6 sm:px-12 w-full">
				<div className="flex">
					<button
						id="go-previous"
						onClick={() => void navigate(-1)}
						className="mr-2 mb-2"
						aria-label="Go back to the previous page"
					>
						<ArrowLeft size={20} className="text-2xl text-lm-gray-900 dark:text-dm-gray-100" />
					</button>
					<H1 heading={t('pageHistory.presentationDetails.title')} hr={false} />
				</div>
				{selectedHistoryItem.length > 0 && (
					<HistoryDetailContent historyItem={selectedHistoryItem} />
				)}
			</div>
	);
};

export default HistoryDetail;
