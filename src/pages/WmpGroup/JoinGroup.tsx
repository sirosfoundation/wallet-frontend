import React, { useContext, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useSearchParams } from 'react-router';
import { Users } from 'lucide-react';
import { H1 } from '@/components/Shared/Heading';
import PageDescription from '@/components/Shared/PageDescription';
import Button from '@/components/Buttons/Button';
import { useTenant } from '@/context/TenantContext';
import { useWmpGroups } from '@/context/WmpGroupContext';
import SessionContext from '@/context/SessionContext';
import { MAX_DISPLAY_NAME } from '@/lib/wmp-group/WmpGroupSession';
import { InviteError, type GroupInvite } from '@/lib/wmp-group/invitation';
import { logger } from '@/logger';

/** The confirmation page for a scanned `wmp://invite` QR code. */
const JoinGroup = () => {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const { buildPath } = useTenant();
	const [params] = useSearchParams();
	const { enabled, readInvite, join } = useWmpGroups();
	const [joining, setJoining] = useState(false);
	const [joinError, setJoinError] = useState<string | null>(null);
	const { api } = useContext(SessionContext);
	// Prefilled from the wallet account; the person can change or clear it.
	const [displayName, setDisplayName] = useState(() => {
		const session = api?.getSession?.();
		return (session?.displayName || session?.username || '').slice(0, MAX_DISPLAY_NAME);
	});

	const scanned = params.get('invite') ?? '';
	const checked = useMemo((): { invite?: GroupInvite; error?: string } => {
		if (!enabled) return { error: t('wmpGroup.notEnabled') };
		try {
			return { invite: readInvite(scanned) };
		} catch (e) {
			if (e instanceof InviteError) return { error: t(`wmpGroup.inviteError.${e.code}`, { defaultValue: e.message }) };
			return { error: t('wmpGroup.inviteError.malformed') };
		}
	}, [enabled, readInvite, scanned, t]);

	const onJoin = async () => {
		if (!checked.invite) return;
		setJoining(true);
		setJoinError(null);
		try {
			const id = await join(checked.invite, displayName);
			navigate(buildPath(`groups/${encodeURIComponent(id)}`), { replace: true });
		} catch (e) {
			logger.warn('wmp group: join failed', (e as Error)?.message);
			setJoinError(t('wmpGroup.joinFailed', { reason: (e as Error)?.message ?? '' }));
			setJoining(false);
		}
	};

	const onCancel = () => navigate(buildPath(), { replace: true });

	return (
		<div className="px-6 sm:px-12 w-full">
			<H1 heading={t('wmpGroup.joinTitle')} />
			<PageDescription description={t('wmpGroup.joinDescription')} />

			{checked.error && (
				<div className="mt-4">
					<p className="text-lm-red dark:text-dm-red">{checked.error}</p>
					<div className="mt-4">
						<Button variant="secondary" onClick={onCancel}>{t('wmpGroup.back')}</Button>
					</div>
				</div>
			)}

			{checked.invite && (
				<div className="mt-4 text-sm px-4 py-3 dark:text-dm-gray-100 shadow border border-lm-gray-400 dark:border-dm-gray-600 rounded-md">
					<div className="flex gap-3 items-center">
						<Users className="h-8 w-8 text-primary dark:text-primary-light shrink-0" />
						<div className="min-w-0">
							<p className="font-semibold break-words">{checked.invite.label || t('wmpGroup.unnamedGroup')}</p>
							<p className="break-all">{t('wmpGroup.via', { relay: new URL(checked.invite.relayOrigin).host })}</p>
							<p>{t('wmpGroup.expires', { time: checked.invite.expiresAt.toLocaleString() })}</p>
						</div>
					</div>
					<label htmlFor="wmp-display-name" className="mt-3 block font-semibold">{t('wmpGroup.displayNameLabel')}</label>
					<input
						id="wmp-display-name"
						type="text"
						className="mt-1 w-full px-3 py-2 bg-lm-gray-200 dark:bg-dm-gray-800 border border-lm-gray-600 dark:border-dm-gray-400 dark:text-white rounded-lg dark:inputDarkModeOverride"
						value={displayName}
						maxLength={MAX_DISPLAY_NAME}
						disabled={joining}
						onChange={(event) => setDisplayName(event.target.value)}
					/>
					<p className="mt-1 text-xs text-lm-gray-800 dark:text-dm-gray-200">{t('wmpGroup.displayNameHint')}</p>
					<p className="mt-3 text-lm-gray-800 dark:text-dm-gray-200">{t('wmpGroup.joinNotice')}</p>
					{joinError && <p className="mt-3 text-lm-red dark:text-dm-red">{joinError}</p>}
					<div className="mt-4 flex gap-2">
						<Button variant="primary" onClick={onJoin} disabled={joining}>
							{joining ? t('wmpGroup.joining') : t('wmpGroup.join')}
						</Button>
						<Button variant="secondary" onClick={onCancel} disabled={joining}>{t('common.cancel', { defaultValue: 'Cancel' })}</Button>
					</div>
				</div>
			)}
		</div>
	);
};

export default JoinGroup;