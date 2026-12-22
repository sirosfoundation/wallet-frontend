import { useContext } from 'react';
import { useParams } from 'react-router';
import { useTranslation } from 'react-i18next';
import CredentialsContext from '@/context/CredentialsContext';
import { useVcEntity } from '@/hooks/useVcEntity';
import CredentialLayout from '@/components/Credentials/CredentialLayout';
import CredentialDebugInfo from '@/components/Credentials/CredentialDebugInfo';

const CredentialDebug = () => {
	const { batchId } = useParams();
	const { t } = useTranslation();
	const { vcEntityList, fetchVcData } = useContext(CredentialsContext);
	const vcEntity = useVcEntity(fetchVcData, vcEntityList, batchId);

	return (
		<CredentialLayout title={t('pageCredentials.debug.title')}>
			{vcEntity && <CredentialDebugInfo vcEntity={vcEntity} />}
		</CredentialLayout>
	);
};

export default CredentialDebug;
