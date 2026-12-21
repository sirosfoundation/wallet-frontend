import type { FC } from 'react';
import { useTranslation } from 'react-i18next';
import type { ProofReview } from './proofReview';

export const ProofDetails: FC<{ proof: ProofReview }> = ({ proof }) => {
	const { t } = useTranslation();
	const ageRequirement = (range: string) => {
		if (range.endsWith('+')) return t('presentCredentialsFlow.proof.atLeast', { age: range.slice(0, -1) });
		const [min, max] = range.split('-');
		if (!max) return t('presentCredentialsFlow.proof.atMost', { age: min });
		return t('presentCredentialsFlow.proof.between', { min, max });
	};

	return <>
		<dt className="font-bold">{t('presentCredentialsFlow.proof.recipient')}</dt>
		<dd className="mt-1 wrap-anywhere"><bdi>{proof.recipient.replace(/^x509_san_dns:/, '')}</bdi></dd>
		{proof.assertions.map((item, index) => (
			<dd key={index} className="mt-2">
				{item.kind === 'age' ? ageRequirement(item.range) : t('presentCredentialsFlow.proof.pseudonym')}
			</dd>
		))}
	</>;
};
