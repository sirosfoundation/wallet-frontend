import React, { useEffect, useContext, useRef } from 'react';
import { useTranslation } from 'react-i18next';

import StatusContext from '@/context/StatusContext';
import { useAddSecurityKey } from '@/hooks/useAddSecurityKey';
import PopupLayout from '@/components/Popups/PopupLayout';
import Button from '@/components/Buttons/Button';
import PasskeyProgress from '@/components/Auth/PasskeyProgress';
import { logger } from '@/logger';

type Props = {
	onDone: () => void;
	onInlineChange?: (inline: boolean) => void;
};

const SecondSecurityKeyPopup = ({ onDone, onInlineChange }: Props) => {
	const { t } = useTranslation();
	const { isOnline } = useContext(StatusContext);
	const addKey = useAddSecurityKey();
	const finishStarted = useRef(false);

	useEffect(() => {
		if (!isOnline) onDone();
	}, [isOnline, onDone]);

	const screen =
		(addKey.needPrfRetry || addKey.prfRetryAccepted) ? 'prf'
		: addKey.beginData ? 'waiting'
		: 'intro';

	const inline = screen === 'waiting' || screen === 'prf';
	useEffect(() => {
		onInlineChange?.(inline);
	}, [inline, onInlineChange]);

	useEffect(() => () =>
		onInlineChange?.(false), [onInlineChange]);

	const onYes = () => {
		addKey.begin('security-key');
	};

	const { pendingCredential, finish } = addKey;

	useEffect(() => {
		if (!pendingCredential || finishStarted.current) return;
		finishStarted.current = true;
		void (async () => {
			try {
				if (await finish(''))
					onDone();
			} catch (e) {
				logger.error('Failed to add a second security key', e);
			} finally {
				finishStarted.current = false;
			}
		})();
	}, [pendingCredential, finish, onDone]);

	if (inline) {
		return (
			<div className="mb-4">
				<PasskeyProgress
					inProgress={true}
					needPrfRetry={addKey.needPrfRetry}
					prfRetryAccepted={addKey.prfRetryAccepted}
					onPrfAnswer={(accept) => addKey.resolvePrfRetryPrompt(accept)}
					onCancel={addKey.cancel}
					authOnceMoreMessage={t('registerPasskey.authOnceMore')}
				/>
			</div>
		);
	}

	return (
		<PopupLayout
			isOpen={true}
			onClose={screen === 'intro' ? onDone : undefined}
			padding="p-6"
			shouldCloseOnOverlayClick={false}
			ariaLabelledBy="second-security-key-title"
		>
			{screen === 'intro' && (
				<div className="flex flex-col text-center">
					<h2 id="second-security-key-title" className="text-xl font-medium text-lm-gray-900 dark:text-dm-gray-50 mb-3">
						{t('secondSecurityKey.title')}
					</h2>
					<p className="text-sm text-lm-gray-900 dark:text-dm-gray-100 mb-6">
						{t('secondSecurityKey.description')}
					</p>
					{addKey.error && (
						<p className="text-sm text-lm-red dark:text-dm-red mb-4">
							{t(`secondSecurityKey.${addKey.error}`)}
						</p>
					)}
					<div className="flex flex-col gap-3">
						<Button
							id="yes-second-security-key"
							variant="primary"
							additionalClassName="w-full"
							onClick={onYes}
							disabled={addKey.isSubmitting}
						>
							{t('secondSecurityKey.yes')}
						</Button>
						<Button
							id="skip-second-security-key"
							variant="outline"
							additionalClassName="w-full"
							onClick={onDone}
							disabled={addKey.isSubmitting}
						>
							{t('secondSecurityKey.skip')}
						</Button>
					</div>
				</div>
			)}
		</PopupLayout>
	);
};

export default SecondSecurityKeyPopup;
