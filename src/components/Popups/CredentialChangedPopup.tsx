import React, { useContext, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { formatDate } from 'wallet-common';
import type { ClaimMetadataEntry } from 'wallet-common';

import { NotificationContext } from '@/context/NotificationContext';
import { useNotifications } from '@/hooks/useNotifications';
import { NotificationType } from '@/lib/notifications/resources';
import type { CredentialChangedNotification } from '@/lib/notifications/resources';
import { ensureStringIsImageDataUri } from '@/lib/utils';
import type { ClaimChange } from '@/lib/verifiable-credentials';
import { claimLabel } from '@/lib/verifiable-credentials';
import { logger } from '@/logger';
import Button from '../Buttons/Button';
import PopupLayout from './PopupLayout';

export type CredentialChangedPopupProps = {
	batchId: string;
	credentialName: string | null;
	claims?: ClaimMetadataEntry[];
};

/**
 * Shows what a reissue changed. Closing it dismisses the notifications.
 */
export default function CredentialChangedPopup({
	batchId,
	credentialName,
	claims = [],
}: Readonly<CredentialChangedPopupProps>): React.ReactElement | null {
	const { t, i18n } = useTranslation();
	const inbox = useContext(NotificationContext)?.inbox;
	const notifications = useNotifications().filter(
		(n): n is CredentialChangedNotification =>
			n.type === NotificationType.CREDENTIAL_CHANGED &&
			n.subject.id === batchId,
	);

	const [isOpen, setIsOpen] = useState(true);

	if (notifications.length === 0) return null;

	const changes = notifications.flatMap((n) =>
		'changes' in n.payload ? n.payload.changes : [],
	);

	const couldNotCompare = notifications.some((n) => 'error' in n.payload);

	const handleClose = async () => {
		setIsOpen(false);

		try {
			await inbox?.dismiss(notifications.map((n) => n.id));
		} catch (error) {
			logger.error('Failed to dismiss credential-changed notifications', error);
		}
	};

	return (
		<PopupLayout
			isOpen={isOpen}
			onClose={handleClose}
			shouldCloseOnOverlayClick={false}
			padding="p-4 md:p-8"
			ariaLabelledBy="credential-changed-title"
			size="lg"
		>
			<h2
				id="credential-changed-title"
				className="mb-4 text-lg font-bold text-lm-gray-900 dark:text-dm-gray-50"
			>
				{t('credentialChangedPopup.title')}
			</h2>
			<p className="mb-6">
				<Trans
					i18nKey={
						couldNotCompare
							? 'credentialChangedPopup.couldNotCompare'
							: 'credentialChangedPopup.description'
					}
					values={{ credentialName: credentialName ?? t('credentialChangedPopup.unnamedCredential') }}
					components={{ em: <em /> }}
				/>
			</p>
			{changes.length > 0 && (
				<table className="mb-6 w-full table-fixed text-sm">
					<thead>
						<tr className="text-left text-lm-gray-800 dark:text-dm-gray-200">
							<th scope="col" className="pb-2 pr-1 font-semibold">
								{t('credentialChangedPopup.before')}
							</th>
							<th scope="col" className="pb-2 pl-1 font-semibold">
								{t('credentialChangedPopup.after')}
							</th>
						</tr>
					</thead>
					{changes.map((change) => (
						<tbody
							key={JSON.stringify(change.path)}
							className="border-t border-lm-gray-400 dark:border-dm-gray-600"
						>
							<tr>
								<th
									scope="rowgroup"
									colSpan={2}
									className="pt-2 pb-1 text-left font-semibold text-lm-gray-900 dark:text-dm-gray-50 wrap-break-word"
								>
									{claimLabel(change.path, claims, i18n.language)}
								</th>
							</tr>
							<tr className="align-top">
								{change.before === undefined && change.after === undefined ? (
									<td colSpan={2} className="pt-1 pb-2">
										{t('credentialChangedPopup.changed')}
									</td>
								) : (
									<>
										<td className="pt-1 pb-2 pr-1">
											<span className="block px-2 py-0.5 rounded-sm font-mono italic wrap-break-word bg-lm-red/10 dark:bg-dm-red/10 text-lm-red dark:text-dm-red">
												{formatValue(change.before)}
											</span>
										</td>
										<td className="pt-1 pb-2 pl-1">
											<span className="block px-2 py-0.5 rounded-sm font-mono font-semibold wrap-break-word bg-lm-green/10 dark:bg-dm-green/10 text-lm-green dark:text-dm-green">
												{formatValue(change.after)}
											</span>
										</td>
									</>
								)}
							</tr>
						</tbody>
					))}
				</table>
			)}
			<hr className="py-2 border-t border-lm-gray-400 dark:border-dm-gray-600" />
			<Button
				id="dismiss-credential-changed-popup"
				variant="primary"
				onClick={handleClose}
				size='lg'
				additionalClassName='w-full'
			>
				{t('credentialChangedPopup.dismiss')}
			</Button>
		</PopupLayout>
	);
}

/**
 * Same rules as the presentation flow, for the values a diff can report.
 */
function formatValue(value: ClaimChange['before']): React.ReactNode {
	if (value === undefined || value === null || value === '') return '-';

	if (typeof value === 'string') {
		const imageSrc = ensureStringIsImageDataUri(value);
		if (imageSrc) {
			return <img className="max-h-20 max-w-full rounded-sm" src={imageSrc} alt="" />;
		}
		return String(formatDate(value, 'date'));
	}

	if (Array.isArray(value)) {
		if (value.length === 0) return '-';

		return value
			.map((item) => {
				if (item === null) return '-';
				if (typeof item === 'string') return String(formatDate(item, 'date'));
				if (typeof item === 'object') return JSON.stringify(item);
				return String(item);
			})
			.join(', ');
	}

	if (typeof value === 'object') return JSON.stringify(value);

	return String(value);
}
