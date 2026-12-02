import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router';
import { Users } from 'lucide-react';
import { H1 } from '@/components/Shared/Heading';
import PageDescription from '@/components/Shared/PageDescription';
import { useTenant } from '@/context/TenantContext';
import { useWmpGroups } from '@/context/WmpGroupContext';

import Button from '@/components/Buttons/Button';
import { inviteFromPasted } from '@/lib/wmp-group/inviteUri';
/** The joined groups (memberships last for the logged-in session). */
const Groups = () => {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const { buildPath } = useTenant();
	const { enabled, groups } = useWmpGroups();

	const [pasted, setPasted] = useState('');
	const [pasteError, setPasteError] = useState<string | null>(null);

	// Join by link: the invite page's link (or the wmp://invite URI) goes to
	// the same confirmation page as a scanned QR code.
	const onJoinWithLink = (event: React.FormEvent) => {
		event.preventDefault();
		const invite = inviteFromPasted(pasted);
		if (!invite) {
			setPasteError(t('wmpGroup.joinWithLinkInvalid'));
			return;
		}
		setPasteError(null);
		navigate(`${buildPath('groups/join')}?invite=${encodeURIComponent(invite)}`);
	};

	return (
		<div className="px-6 sm:px-12 w-full">
			<H1 heading={t('wmpGroup.groupsTitle')} />
			<PageDescription description={t('wmpGroup.groupsDescription')} />
			{!enabled && <p className="mt-4 text-lm-gray-800 dark:text-dm-gray-200">{t('wmpGroup.notEnabled')}</p>}
			{enabled && (
				<form onSubmit={onJoinWithLink} className="mt-4">
					<label htmlFor="wmp-invite-link" className="block text-sm font-semibold dark:text-dm-gray-100">
						{t('wmpGroup.joinWithLinkTitle')}
					</label>
					<div className="mt-1 flex gap-2">
						<input
							id="wmp-invite-link"
							type="text"
							className="w-full px-3 py-2 bg-lm-gray-200 dark:bg-dm-gray-800 border border-lm-gray-600 dark:border-dm-gray-400 dark:text-white rounded-lg dark:inputDarkModeOverride"
							placeholder={t('wmpGroup.joinWithLinkPlaceholder')}
							value={pasted}
							onChange={(event) => setPasted(event.target.value)}
						/>
						<Button type="submit" variant="primary" disabled={!pasted.trim()}>{t('wmpGroup.join')}</Button>
					</div>
					{pasteError && <p className="mt-2 text-lm-red dark:text-dm-red">{pasteError}</p>}
				</form>
			)}
			{enabled && groups.length === 0 && (
				<p className="mt-4 text-lm-gray-800 dark:text-dm-gray-200">{t('wmpGroup.noGroups')}</p>
			)}
			<div className="mt-2 space-y-2">
				{groups.map((g) => (
					<button
						key={g.id}
						type="button"
						onClick={() => navigate(buildPath(`groups/${encodeURIComponent(g.id)}`))}
						className="text-sm px-4 py-2 dark:text-dm-gray-100 shadow border border-lm-gray-400 dark:border-dm-gray-600 rounded-md w-full text-left"
					>
						<div className="flex gap-2 items-center">
							<Users className="h-8 w-8 text-primary dark:text-primary-light shrink-0" />
							<div className="min-w-0">
								<p className="font-semibold break-words">{g.label || t('wmpGroup.unnamedGroup')}</p>
								<p className="break-all">{t('wmpGroup.via', { relay: new URL(g.relayOrigin).host })}</p>
								<p>{t('wmpGroup.messageCount', { count: g.messages.length })}</p>
							</div>
						</div>
					</button>
				))}
			</div>
		</div>
	);
};

export default Groups;