import React, { FormEvent, KeyboardEvent, ReactNode, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';

import StatusContext from '@/context/StatusContext';
import SessionContext from '@/context/SessionContext';
import AppSettingsContext, { ColorScheme } from '@/context/AppSettingsContext';

import useScreenType from '../../hooks/useScreenType';

import { UserData, WebauthnCredential } from '../../api/types';
import { compareBy, toBase64Url } from '@/lib/utils';
import { passkeyUserName, withAuthenticatorAttachmentFromHints } from '@/lib/utils/webauthn';
import { getKnownUser } from '@/lib/known-users';
import { formatDate } from 'wallet-common';
import { getPrfKey, initPrf } from '@/lib/utils/prf';

import DeletePopup from '../../components/Popups/DeletePopup';
import Button from '../../components/Buttons/Button';
import { H1, H2, H3 } from '../../components/Shared/Heading';
import PageDescription from '../../components/Shared/PageDescription';
import LanguageSelector from '../../components/LanguageSelector/LanguageSelector';
import { Bell,  ChevronDown, CircleCheckIcon, Edit, FingerprintIcon, Laptop, LoaderCircle, Lock, LockOpen, Moon, Smartphone, SmartphoneNfcIcon, Sun, Trash2 } from 'lucide-react';
import { UsbStickDotIcon } from '@/components/Shared/CustomIcons';
import { APP_VERSION } from '@/config';
import { logger } from '@/logger';
import { useWalletCompanion } from '@/context/WalletCompanionContext';
import { usePrivateData } from '@/hooks/usePrivateData';
import type { PasskeyPrf, PrivateData } from '@/lib/private-data';

const UNLOCK_TIMEOUT_MS = 5 * 60 * 1000;

function useWebauthnCredentialNickname(credential: WebauthnCredential): string {
	const { t } = useTranslation();
	if (credential) {
		return credential.nickname || `${t('pageSettings.passkeyItem.unnamed')} ${credential.id.substring(0, 8)}`;
	} else {
		return "";
	}
}

const Dialog = ({
	children,
	open,
	onCancel,
}: {
	children: ReactNode,
	open: boolean,
	onCancel: () => void,
}) => {
	const dialog = useRef<HTMLDialogElement | null>(null);

	useEffect(
		() => {
			if (dialog.current) {
				if (open) {
					dialog.current.showModal();
				} else {
					dialog.current.close();
				}
			}
		},
		[dialog, open],
	);

	return (
		<dialog
			ref={dialog}
			className="p-4 pt-8 text-center md:space-y-6 sm:p-8 bg-lm-gray-50 dark:bg-dm-gray-950 border border-lm-gray-400 dark:border-dm-gray-600 rounded-lg backdrop:bg-black/80"
			style={{ minWidth: '30%' }}
			onCancel={onCancel}
		>
			{children}
		</dialog>
	);
};

const WebauthnRegistation = ({
	trustedPasskey,
	onSuccess,
}: {
	trustedPasskey: PasskeyPrf | null,
	onSuccess: () => void,
}) => {
	const { isOnline } = useContext(StatusContext);
	const { api } = useContext(SessionContext);
	const { privateData } = usePrivateData();
	const [beginData, setBeginData] = useState(null);
	const [pendingCredential, setPendingCredential] = useState(null);
	const [nickname, setNickname] = useState("");
	const [isSubmitting, setIsSubmitting] = useState(false);
	const [needPrfRetry, setNeedPrfRetry] = useState(false);
	const [resolvePrfRetryPrompt, setResolvePrfRetryPrompt] = useState<null | ((accept: boolean) => void)>(null);
	const [prfRetryAccepted, setPrfRetryAccepted] = useState(false);
	const { t } = useTranslation();
	const screenType = useScreenType();

	const stateChooseNickname = Boolean(beginData) && !needPrfRetry;

	const onBegin = useCallback(
		async (webauthnHint) => {
			setBeginData(null);
			setIsSubmitting(true);
			setPendingCredential(null);

			const beginResp = await api.post('/user/session/passkeys/begin', {});
			logger.debug("begin", beginResp);
			const beginData = beginResp.data;

			if (beginData.challengeId) {
				setBeginData(beginData);

				const hints = [webauthnHint];

				const user = beginData.createOptions.publicKey.user;

				const knownUser = getKnownUser(
					window.localStorage,
					api.getSession().uuid,
				);

				const userName = knownUser
					? passkeyUserName(
						knownUser.displayName,
						knownUser.tenant?.displayName,
					)
					: user.name;

				const createOptions = {
					...beginData.createOptions,
					publicKey: {
						...beginData.createOptions.publicKey,
						user: { ...user, name: userName, displayName: userName },
						hints,
						authenticatorSelection: withAuthenticatorAttachmentFromHints(beginData.createOptions.publicKey.authenticatorSelection, hints),
					},
				};

				try {
					const credential = await navigator.credentials.create(createOptions);
					logger.debug("created", credential);
					setPendingCredential(credential);
				} catch (e) {
					logger.error("Failed to register", e);
					setBeginData(null);
					setPendingCredential(null);
				}
				setIsSubmitting(false);
			}
		},
		[api],
	);

	const onCancel = () => {
		logger.debug("onCancel");
		setPendingCredential(null);
		setBeginData(null);
		setNeedPrfRetry(false);
		setResolvePrfRetryPrompt(null);
		setPrfRetryAccepted(false);
		setIsSubmitting(false);
	};

	const onFinish = async (event) => {
		event.preventDefault();
		logger.debug("onFinish", event);

		if (beginData && pendingCredential && trustedPasskey) {
			try {
				let passkey: PasskeyPrf | null = null;
				await initPrf(
					pendingCredential,
					crypto.getRandomValues(new Uint8Array(32)),
					async () => {
						setNeedPrfRetry(true);
						return new Promise<boolean>((resolve, reject) => {
							setResolvePrfRetryPrompt(() => resolve);
						}).finally(() => {
							setNeedPrfRetry(false);
							setPrfRetryAccepted(true);
							setResolvePrfRetryPrompt(null);
						});
					},
					async (credentialId, prfInput, prfOutput) => {
						passkey = { credentialId, prfInput, prfOutput };
					},
				);
				if (!passkey) throw new Error('No PRF output from the new passkey');

				setIsSubmitting(true);
				await api.post('/user/session/passkeys/finish', {
					challengeId: beginData.challengeId,
					nickname,
					credential: {
						type: pendingCredential.type,
						id: pendingCredential.id,
						rawId: pendingCredential.rawId,
						response: {
							attestationObject: pendingCredential.response.attestationObject,
							clientDataJSON: pendingCredential.response.clientDataJSON,
							transports: pendingCredential.response.getTransports(),
						},
						authenticatorAttachment: pendingCredential.authenticatorAttachment,
						clientExtensionResults: pendingCredential.getClientExtensionResults(),
					},
				});

				await privateData.addPasskey(passkey, trustedPasskey);

				onSuccess();
				setNickname("");

			} catch (e) {
				logger.error("Failed to finish registration", e);

			} finally {
				onCancel();
			}
		} else {
			logger.error("Invalid state:", beginData, pendingCredential);
		}
	};

	const registrationInProgress = Boolean(beginData || pendingCredential);

	return (
		<div className="flex flex-row flex-wrap items-baseline gap-2">
			<span className="grow">{t('pageSettings.addPasskey')}</span>
			{
				[
					{ hint: "client-device", btnLabel: t('common.platformPasskey'), Icon: FingerprintIcon },
					{ hint: "security-key", btnLabel: t('common.externalPasskey'), Icon: UsbStickDotIcon },
					{ hint: "hybrid", btnLabel: t('common.hybridPasskey'), Icon: SmartphoneNfcIcon },
				].map(({ Icon, hint, btnLabel }) => (
					<Button
						key={hint}
						id={`add-passkey-settings-${hint}`}
						onClick={() => onBegin(hint)}
						variant="outline"
						disabled={registrationInProgress || !isOnline || !trustedPasskey}
						ariaLabel={(
							!isOnline
								? t("common.offlineTitle")
								: (screenType !== 'desktop' ? t('pageSettings.addPasskey') : "")
						)}
						title={(
							!isOnline
								? t("common.offlineTitle")
								: (screenType !== 'desktop' ? t('pageSettings.addPasskeyTitle') : "")
						)}
					>
						<div className="flex items-center">
							<Icon size={18} />
							<span className='hidden md:block ml-2'>
								{btnLabel}
							</span>
						</div>
					</Button>
				))
			}

			<Dialog
				open={stateChooseNickname}
				onCancel={onCancel}
			>
				<form method="dialog" onSubmit={onFinish}>
					{pendingCredential
						? (
							<>
								<H2 heading={t('registerPasskey.messageSuccess')} hr={false} flexJustifyContent='center' />
								<p className="mb-2 dark:text-white">{t('registerPasskey.giveNickname')}</p>
								<input
									type="text"
									className="my-4 w-full px-3 py-2 bg-lm-gray-200 dark:bg-dm-gray-800 border border-lm-gray-600 dark:border-dm-gray-400 dark:text-white rounded-lg dark:inputDarkModeOverride"
									aria-label={t('registerPasskey.nicknameAriaLabel')}
									autoFocus={true}
									disabled={isSubmitting}
									onChange={(event) => setNickname(event.target.value)}
									placeholder={t('registerPasskey.nicknamePlaceholder')}
									value={nickname}
								/>
							</>
						)
						: (
							<>
								<p className='dark:text-white'>{t('registerPasskey.messageInteract')}</p>
							</>
						)
					}

					<div className="pt-2 flex justify-center gap-2">
						<Button
							id="cancel-add-passkey-settings"
							onClick={onCancel}
							disabled={isSubmitting}
						>
							{t('common.cancel')}
						</Button>

						{pendingCredential && (
							<Button
								id="save-add-passkey-settings"
								type="submit"
								variant="primary"
								disabled={isSubmitting}
							>
								{t('common.save')}
							</Button>
						)}
					</div>

				</form>
			</Dialog>

			<Dialog
				open={needPrfRetry && !prfRetryAccepted}
				onCancel={() => resolvePrfRetryPrompt(false)}
			>
				<H2 heading={t('registerPasskey.messageDone')} flexJustifyContent='center' hr={false}/>
				<p className='dark:text-white'>{t('registerPasskey.passkeyCreated')}</p>
				<p className='dark:text-white'>{t('registerPasskey.authOnceMore')}</p>

				<div className='flex justify-center gap-2'>
					<Button
						id="cancel-prf-passkey-settings"
						onClick={() => resolvePrfRetryPrompt(false)}
					>
						{t('common.cancel')}
					</Button>

					<Button
						id="continue-prf-passkey-settings"
						onClick={() => resolvePrfRetryPrompt(true)}
						variant="primary"
						disabled={prfRetryAccepted}
					>
						{t('common.continue')}
					</Button>
				</div>

			</Dialog>

			<Dialog
				open={prfRetryAccepted}
				onCancel={onCancel}
			>
				<p className='dark:text-white'>{t('registerPasskey.messageInteractNewPasskey')}</p>
				<div className='flex justify-center'>
					<Button
						id="cancel-in-progress-prf-settings"

						onClick={onCancel}
					>
						{t('common.cancel')}
					</Button>
				</div>
			</Dialog>
		</div>
	);
};

const UnlockMainKey = ({
	onUnlock,
}: {
	onUnlock: (trustedPasskey: PasskeyPrf) => void,
}) => {
	const { isOnline } = useContext(StatusContext);
	const { api } = useContext(SessionContext);
	const { privateData } = usePrivateData();
	const [inProgress, setInProgress] = useState(false);
	const [error, setError] = useState('');
	const { t } = useTranslation();

	const onBeginUnlock = useCallback(
		async () => {
			setInProgress(true);
			try {
				setError('');
				const trustedPasskey = await promptForTrustedPasskey(
					privateData,
					api.getSession().uuid,
				);
				onUnlock(trustedPasskey);
			} catch (e) {
				// Using a switch here so the t() argument can be a literal, to ease searching
				switch (e?.cause?.errorId) {
					case 'passkeyInvalid':
						setError(t('loginSignup.passkeyInvalid'));
						break;

					case 'passkeyLoginFailedTryAgain':
					case 'prf_retry_failed':
						setError(t('loginSignup.passkeyLoginFailedTryAgain'));
						break;

					default:
						throw e;
				}
			} finally {
				setInProgress(false);
			}
		},
		[api, privateData, onUnlock, t],
	);

	return (
		<div className="flex flex-col items-center">
			<Button
				id="unlock-passkey-management-settings"
				onClick={onBeginUnlock}
				variant="primary"
				disabled={inProgress || !isOnline}
				ariaLabel={!isOnline ? t("common.offlineTitle") : t('pageSettings.unlockSensitive')}
				title={!isOnline ? t("common.offlineTitle") : t('pageSettings.unlockSensitiveTitle')}
			>
				<div className="flex items-center">
					{inProgress
						? <LoaderCircle size={18} className="animate-spin" />
						: <Lock size={18} />
					}
					<span className='ml-2'>
						{inProgress
							? t('pageSettings.unlockingSensitive')
							: t('pageSettings.unlockSensitive')
						}
					</span>
				</div>
			</Button>
			{error &&
				<p className="text-lm-red dark:text-dm-red mt-2">
					{error}
				</p>
			}
		</div>
	);
};

const WebauthnCredentialItem = ({
	credential,
	onDelete,
	onRename,
}: {
	credential: WebauthnCredential,
	onDelete?: false | (() => Promise<void>),
	onRename: (credential: WebauthnCredential, nickname: string | null) => Promise<boolean>,
}) => {
	const { isOnline } = useContext(StatusContext);
	const [nickname, setNickname] = useState(credential.nickname || '');
	const [editing, setEditing] = useState(false);
	const { t } = useTranslation();
	const currentLabel = useWebauthnCredentialNickname(credential);
	const [submitting, setSubmitting] = useState(false);
	const [isDeleteConfirmationOpen, setIsDeleteConfirmationOpen] = useState(false);
	const [loading, setLoading] = useState(false);

	const openDeleteConfirmation = () => setIsDeleteConfirmationOpen(true);
	const closeDeleteConfirmation = () => setIsDeleteConfirmationOpen(false);

	const handleDelete = async () => {
		if (onDelete) {
			setLoading(true);
			await onDelete(); // Wait for the delete function to complete
			setLoading(false);
			closeDeleteConfirmation();
		}
	};

	const onCancelEditing = useCallback(
		() => {
			setNickname(credential.nickname || '');
			setEditing(false);
		},
		[credential.nickname],
	);

	const onKeyUp = useCallback(
		(event: KeyboardEvent<HTMLInputElement>) => {
			if (event.key === "Escape") {
				onCancelEditing();
			}
		},
		[onCancelEditing],
	);

	const onSubmit = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		setSubmitting(true);
		try {
			const result = await onRename(credential, nickname);
			if (result) {
				setEditing(false);
			}
		} finally {
			setSubmitting(false);
		}
	};

	return (
		<form
			className="mb-2 pl-4 px-4 py-2 border border-lm-gray-400 dark:border-dm-gray-600 rounded-lg flex flex-row flex-wrap gap-y-2 overflow-x-auto"
			onSubmit={onSubmit}
		>
			<div className="grow">
				{editing
					? (
						<>
							<div className="flex items-center gap-2">
								<p className="font-semibold dark:text-white">
									{t('pageSettings.passkeyItem.nickname')}:&nbsp;
								</p>
								<input
									className="w-36 px-3 py-2 bg-lm-gray-200 dark:bg-dm-gray-800 border border-lm-gray-600 dark:border-dm-gray-400 dark:text-white rounded-lg dark:inputDarkModeOverride"

									type="text"
									placeholder={t('pageSettings.passkeyItem.nicknameInput')}
									value={nickname}
									onChange={(event) => setNickname(event.target.value)}
									aria-label={t('pageSettings.passkeyItem.nicknameInputAriaLabel', { passkeyLabel: currentLabel })}
									onKeyUp={onKeyUp}
									disabled={submitting}
								/>
							</div>
						</>
					)
					: (
						<div className="flex items-center">
							<p>
								<span className="font-semibold dark:text-white">
									{t('pageSettings.passkeyItem.nickname')}:&nbsp;
								</span>
								<span className="italic">
									{currentLabel}
								</span>
							</p>
						</div>
					)
				}
				<p className='dark:text-white'>
					<span className="font-semibold">
						{t('pageSettings.passkeyItem.created')}:&nbsp;
					</span>
					{formatDate(credential.createTime)}
				</p>
				<p className='dark:text-white'>
					<span className="font-semibold">
						{t('pageSettings.passkeyItem.lastUsed')}:&nbsp;
					</span>
					{formatDate(credential.lastUseTime)}</p>
				<p className='dark:text-white flex gap-3 items-center'>
					<span className="font-semibold">
						{t('pageSettings.passkeyItem.canEncrypt')}:&nbsp;
					</span>
					{credential.prfCapable ? t('pageSettings.passkeyItem.canEncryptYes') : t('pageSettings.passkeyItem.canEncryptNo')}
				</p>
			</div>

			<div className="items-start	flex gap-2">
				{editing
					? (

						<div className='flex gap-2'>
							<Button
								id="cancel-editing-settings"
								onClick={onCancelEditing}
								disabled={submitting}
								ariaLabel={t('pageSettings.passkeyItem.cancelChangesAriaLabel', { passkeyLabel: currentLabel })}
							>
								{t('common.cancel')}
							</Button>
							<Button
								id="save-editing-settings"
								type="submit"
								disabled={submitting}
								variant="primary"
							>
								{t('common.save')}
							</Button>
						</div>
					)
					: (
						<Button
							id="rename-passkey"
							onClick={() => setEditing(true)}
							variant="primary"
							disabled={!isOnline}
							aria-label={t('pageSettings.passkeyItem.renameAriaLabel', { passkeyLabel: currentLabel })}
							title={!isOnline ? t("common.offlineTitle") : ""}
						>
							<Edit size={18} className="mr-2" />
							{t('pageSettings.passkeyItem.rename')}
						</Button>
					)
				}

				{onDelete && (
					<Button
						id="delete-passkey"
						onClick={openDeleteConfirmation}
						variant="delete"
						disabled={!isOnline}
						aria-label={t('pageSettings.passkeyItem.deleteAriaLabel', { passkeyLabel: currentLabel })}
						title={!isOnline ? t("common.offlineTitle") : t("pageSettings.passkeyItem.deleteButtonTitleUnlocked", { passkeyLabel: currentLabel })}
						additionalClassName='ml-2 py-3'
					>
						<Trash2 size={18} />
					</Button>
				)}
				<DeletePopup
					isOpen={isDeleteConfirmationOpen}
					onConfirm={handleDelete}
					onClose={closeDeleteConfirmation}
					message={
						<Trans
							i18nKey="pageSettings.passkeyItem.messageDeletePasskey"
							values={{ nickname: nickname }}
							components={{ strong: <strong /> }}
						/>
					}
					loading={loading}
				/>
			</div>
		</form>
	);
};

const Settings = () => {
	const { isOnline, updateAvailable } = useContext(StatusContext);
	const { api, logout } = useContext(SessionContext);
	const { setColorScheme, settings } = useContext(AppSettingsContext);
	const { privateData, state } = usePrivateData();
	const [userData, setUserData] = useState<UserData>(null);
	const { webauthnCredentialCredentialId: loggedInPasskeyCredentialId } = api.getSession();
	const [trustedPasskey, setTrustedPasskey] = useState<PasskeyPrf | null>(null);
	const unlocked = trustedPasskey !== null;

	// Locks again after a while, so that the passkey's keys do not stay in
	// memory while the page is left open.
	useEffect(() => {
		if (!trustedPasskey) return;

		const timeout = setTimeout(() => setTrustedPasskey(null), UNLOCK_TIMEOUT_MS);
		return () => clearTimeout(timeout);
	}, [trustedPasskey]);
	const showDelete = userData?.webauthnCredentials?.length > 1;
	const { t } = useTranslation();
	const [isDeleteConfirmationOpen, setIsDeleteConfirmationOpen] = useState(false);
	const [loading, setLoading] = useState(false);
	const screenType = useScreenType();
	const walletCompanion = useWalletCompanion();

	const openDeleteConfirmation = () => setIsDeleteConfirmationOpen(true);
	const closeDeleteConfirmation = () => setIsDeleteConfirmationOpen(false);
	const [successMessage, setSuccessMessage] = useState('');
	const [obliviousSettingsMessage, setObliviousSettingsMessage] = useState('');

	const deleteAccount = async () => {
		try {
			const { uuid } = api.getSession();

			await api.del('/user/session');
			await privateData.forgetUser(uuid);
			await logout();
		} catch (err) {
			logger.debug('Error = ', err);
		}
	};

	const handleDelete = async () => {
		if (unlocked) {
			// NOTE: Unlocking is purely a client-side safeguard against accidents.
			// It is not enforced on the server side and can be easily bypassed.
			setLoading(true);
			await deleteAccount();
			closeDeleteConfirmation();
			setLoading(false);
		}
	};

	const refreshData = useCallback(
		async () => {
			try {
				const response = await api.get('/user/session/account-info');
				const userData = {
					...response.data,
					settings: state?.settings,
				};
				logger.debug(userData);
				setUserData(userData);
				dispatchEvent(new CustomEvent("settingsChanged"));
			} catch (error) {
				logger.error('Failed to fetch data', error);
			}
		},
		[api, state, setUserData],
	);

	useEffect(
		() => {
			refreshData();
		},
		[refreshData],
	);

	const deleteWebauthnCredential = async (credential: WebauthnCredential) => {
		if (!trustedPasskey) return;

		try {
			// The chain first, so that the next upload no longer lists the
			// passkey, before the backend forgets it.
			await privateData.removePasskey(credential.credentialId, trustedPasskey);
			await api.del(`/user/session/passkeys/${credential.id}`);

			await refreshData();
		} catch (e) {
			logger.error("Failed to delete WebAuthn credential", e);
			throw e;
		} finally {
			setTrustedPasskey(null);
		}
	};

	const onRenameWebauthnCredential = async (credential: WebauthnCredential, nickname: string): Promise<boolean> => {
		const deleteResp = await api.post(`/user/session/webauthn/credential/${credential.id}/rename`, {
			nickname,
		});
		refreshData();
		if (deleteResp.status === 204) {
			return true;
		} else {
			logger.error("Failed to rename WebAuthn credential", deleteResp.status, deleteResp);
			return false;
		}
	};

	const loggedInPasskey = userData?.webauthnCredentials.find(
		cred => toBase64Url(cred.credentialId) === loggedInPasskeyCredentialId);

	const handleTokenMaxAgeChange = async (newMaxAge: string) => {
		try {
			if (isNaN(parseInt(newMaxAge))) {
				throw new Error("Update token max age: newMaxAge is not a number");
			}

			await privateData.changeSettings({
				openidRefreshTokenMaxAgeInSeconds: newMaxAge,
			});

			logger.debug('Settings updated successfully');
			setSuccessMessage(t('pageSettings.rememberIssuer.successMessage'));
			setTimeout(() => {
				setSuccessMessage('');
			}, 3000);
			refreshData();
		} catch (error) {
			logger.error('Failed to update settings', error);
		}
	};

	const handleObliviousChange = async (useOblivious: string) => {
		try {
			if (!['true', 'false'].includes(useOblivious)) {
				throw new Error("Update useOblivious: invalid value");
			}

			await privateData.changeSettings({
				useOblivious: useOblivious.toString(),
			});

			logger.debug('Settings updated successfully');
			setObliviousSettingsMessage(t('pageSettings.oblivious.successMessage'));
			setTimeout(() => {
				setObliviousSettingsMessage('');
			}, 3000);
			refreshData();
		} catch (error) {
			logger.error('Failed to update settings', error);
		}
	}

	return (
		<>
			<div className="px-6 sm:px-12 w-full">
				{userData && (
					<>
						<H1 heading={t('common.navItemSettings')} />
						<PageDescription description={t('pageSettings.description')} />

						<div className="my-2 py-2">
							<H2 heading={t('pageSettings.title.language')} />
							<div className="relative inline-block min-w-36">
								<div className="relative">
									<LanguageSelector className="h-10 pl-3 pr-10 bg-lm-gray-200 dark:bg-dm-gray-800 border border-lm-gray-600 dark:border-dm-gray-400 dark:text-white rounded-lg dark:inputDarkModeOverride appearance-none" showName={true} />
								</div>
							</div>
						</div>
						<div className="my-2 py-2">
							<H2 heading={t('pageSettings.appearance.title')} />
							<div className='pt-4'>
								<H3 heading={t('pageSettings.appearance.colorScheme.title')}>
								</H3>
								<p className='mb-2 dark:text-white'>
									{t('pageSettings.appearance.colorScheme.description')}
								</p>
							</div>
							<div className="flex gap-2">
								<div className="relative">
									<span className="absolute top-[50%] left-3 transform -translate-y-[50%] pointer-events-none">
										{settings.colorScheme === 'light' && <Sun size={18} />}
										{settings.colorScheme === 'dark' && <Moon size={18} />}
										{settings.colorScheme === 'system' && (screenType === 'desktop' ? <Laptop size={18} /> : <Smartphone size={18} />)}
									</span>
									<select
										className="h-10 pl-10 pr-10 bg-lm-gray-200 dark:bg-dm-gray-800 border border-lm-gray-600 dark:border-dm-gray-400 dark:text-white rounded-lg dark:inputDarkModeOverride appearance-none"
										value={settings.colorScheme}
										onChange={(e) => setColorScheme(e.target.value as ColorScheme)}
									>
										<option value="system">
											{t('pageSettings.appearance.colorScheme.system')}
										</option>
										<option value="light">
											{t('pageSettings.appearance.colorScheme.light')}
										</option>
										<option value="dark">
											{t('pageSettings.appearance.colorScheme.dark')}
										</option>
									</select>
									<span className="absolute right-2 top-[50%] transform -translate-y-[50%] pointer-events-none">
										<ChevronDown size={18} />
									</span>
								</div>
							</div>
						</div>
						<div className="my-2 py-2">
							<H2 heading={t('pageSettings.title.loggedInPasskey')} />
							{loggedInPasskey && (
								<WebauthnCredentialItem
									key={loggedInPasskey.id}
									credential={loggedInPasskey}
									onRename={onRenameWebauthnCredential}
								/>
							)}
						</div>
						<div className="my-2 py-2">
							<H2 heading={t('pageSettings.title.rememberIssuer')} />
							<p className='mb-2 dark:text-white'>
								{t('pageSettings.rememberIssuer.description')}
							</p>
							<div className='flex gap-2 items-center'>
								<div className="relative inline-block min-w-36">
									<div className="relative">
										<select
											className={`h-10 pl-3 pr-10 bg-lm-gray-200 dark:bg-dm-gray-800 border border-lm-gray-600 dark:border-dm-gray-400 dark:text-white rounded-lg dark:inputDarkModeOverride appearance-none`}
											defaultValue={userData.settings.openidRefreshTokenMaxAgeInSeconds}
											onChange={(e) => handleTokenMaxAgeChange(e.target.value)}
										>
											<option value="0">{t('pageSettings.rememberIssuer.options.none')}</option>
											<option value="3600">{t('pageSettings.rememberIssuer.options.hour')}</option>
											<option value={`${24 * 3600}`}>{t('pageSettings.rememberIssuer.options.day')}</option>
											<option value={`${7 * 24 * 3600}`}>{t('pageSettings.rememberIssuer.options.week')}</option>
											<option value={`${30 * 24 * 3600}`}>{t('pageSettings.rememberIssuer.options.month')}</option>
										</select>
										<span className="absolute top-1/2 right-2 transform -translate-y-[43%] pointer-events-none">
											<ChevronDown size={18} className='dark:text-white' />
										</span>
									</div>
								</div>
								{successMessage && (
									<div className="text-md text-lm-green dark:text-dm-green">
										{successMessage}
									</div>
								)}
							</div>
						</div>
						<div className="my-2 py-2">
							<H2 heading={t('pageSettings.oblivious.title')} />
							<p className='mb-2 dark:text-white'>
								{t('pageSettings.oblivious.description')}
							</p>
							<div className='flex gap-2 items-center'>
								<div className="relative inline-block min-w-36">
									<div className="relative">
										<select
											className={`h-10 pl-3 pr-10 bg-lm-gray-200 dark:bg-dm-gray-800 border border-lm-gray-600 dark:border-dm-gray-400 text-lm-gray-900 dark:text-white rounded-lg dark:inputDarkModeOverride appearance-none`}
											defaultValue={userData.settings.useOblivious}
											onChange={(e) => handleObliviousChange(e.target.value)}
											disabled={!isOnline}
											title={!isOnline ? t("common.offlineTitle") : undefined}
										>
											<option value="false">{t('pageSettings.oblivious.disabled')}</option>
											<option value="true">{t('pageSettings.oblivious.gunet')}</option>
										</select>
										<span className="absolute top-1/2 right-2 transform -translate-y-[43%] pointer-events-none">
											<ChevronDown size={18} className='dark:text-white' />
										</span>
									</div>
								</div>
								{obliviousSettingsMessage && (
									<div className="text-md text-lm-green dark:text-lm-green">
										{obliviousSettingsMessage}
									</div>
								)}
							</div>
						</div>
						{walletCompanion && (
							<div className="my-2 py-2">
								<H2 heading={t('pageSettings.walletCompanion.title')} />
								<div className='space-y-2'>
									<p className=' dark:text-white'>
										{t('pageSettings.walletCompanion.description')}
									</p>

									{walletCompanion.isRegistered ? (
										<p className='text-lm-green dark:text-dm-green'>
											<CircleCheckIcon size={18} className="inline mr-1" />
											{t('pageSettings.walletCompanion.registered')}
										</p>
									) : (
										<Button onClick={walletCompanion.register} variant="primary">
											{t('pageSettings.walletCompanion.register')}
										</Button>
									)}
									<p className='text-sm dark:text-white'>
										{t('pageSettings.walletCompanion.detected', { version: walletCompanion.api.version })}
									</p>
								</div>
							</div>
						)}
						<div className="mt-2 mb-2 py-2">
							<H2 heading={t('pageSettings.title.manageAcount')}>
								{unlocked && (
									<Button
										id="lock-passkey-management-settings"
										onClick={() => setTrustedPasskey(null)}
										variant="link"
										title={t('pageSettings.lockSensitiveTitle')}
									>
										<div className="flex items-center">
											<LockOpen size={18} />
											<span className='ml-2'>
												{t('pageSettings.lockSensitive')}
											</span>
										</div>
									</Button>
								)}
							</H2>
							<div className='mb-2 relative'>
								{!unlocked && (
									<div className="absolute -inset-1 z-10 flex items-center justify-center rounded-lg bg-lm-gray-100/60 dark:bg-dm-gray-900/70 backdrop-blur-xs">
										<UnlockMainKey onUnlock={setTrustedPasskey} />
									</div>
								)}
								<div className="pt-4">
									<H3 heading={t('pageSettings.title.manageOtherPasskeys')}>
									</H3>
									<WebauthnRegistation
										trustedPasskey={trustedPasskey}
										onSuccess={() => {
											setTrustedPasskey(null);
											refreshData();
										}}
									/>
									<ul className="mt-4">

										{userData.webauthnCredentials
											.filter(cred => !loggedInPasskey || cred.id !== loggedInPasskey.id)
											.sort(compareBy((cred: WebauthnCredential) => new Date(cred.createTime)))
											.map(cred => (
												<WebauthnCredentialItem
													key={cred.id}
													credential={cred}
													onDelete={showDelete && (() => deleteWebauthnCredential(cred))}
													onRename={onRenameWebauthnCredential}
												/>
											))}
										{userData.webauthnCredentials
											.filter(cred => !loggedInPasskey || cred.id !== loggedInPasskey.id).length === 0 && (
												<p className='dark:text-white'>{t('pageSettings.noOtherPasskeys')}</p>
											)}
									</ul>
								</div>

								<div className="pt-4">
									<H3 heading={t('pageSettings.deleteAccount.title')}>
									</H3>
									<p className='mb-2 dark:text-white'>
										{t('pageSettings.deleteAccount.description')}
									</p>
									<Button
										id="delete-account"
										onClick={openDeleteConfirmation}
										variant="delete"
										disabled={!unlocked || !isOnline}
										title={unlocked && !isOnline ? t("common.offlineTitle") : !unlocked ? t("pageSettings.deleteAccount.deleteButtonTitleLocked") : ""}
									>
										<Trash2 size={18} />
										{t('pageSettings.deleteAccount.buttonText')}
									</Button>
								</div>
							</div>

						</div>
						<div className="my-2 py-2">
							<div className='relative'>
								<H2 heading={t('pageSettings.title.appVersion')} />
								{updateAvailable && (
									<Bell
										size={22}
										className="text-lm-green dark:text-dm-green absolute top-0 left-[105px]"
									/>
								)}
							</div>
							{updateAvailable ? (
								<p className='mb-2 dark:text-white'>
									<Trans
										i18nKey="pageSettings.appVersion.descriptionOldVersion"
										values={{ react_app_version: APP_VERSION }}
										components={{
											reloadButton:
												<button
													id="reload-update-version"
													className='text-primary dark:text-brand-light underline'
													onClick={() => window.location.reload()}
												/>,
											strong: <strong />,
											br: <br />,
										}}
									/>
								</p>
							) : (
								<p className='mb-2 dark:text-white'>
									{t('pageSettings.appVersion.descriptionLatestVersion', { react_app_version: APP_VERSION })}
								</p>
							)}

						</div>
					</>
				)}
				<DeletePopup
					isOpen={isDeleteConfirmationOpen}
					onConfirm={handleDelete}
					onClose={closeDeleteConfirmation}
					message={
						<Trans
							i18nKey="pageSettings.deleteAccount.message"
							components={{ strong: <strong /> }}
						/>
					}
					loading={loading}
				/>
			</div>
		</>
	);
};

export default Settings;

/**
 * Asks for one of the account's passkeys, because only an already trusted
 * passkey can sign a change to the chain.
 */
async function promptForTrustedPasskey(
	privateData: PrivateData,
	userId: string,
): Promise<PasskeyPrf> {
	const passkeys = await privateData.passkeysForPrompt(userId);

	let trustedPasskey: PasskeyPrf | null = null;
	await getPrfKey(
		passkeys,
		null,
		async () => true,
		async (credentialId, prfInput, prfOutput) => {
			trustedPasskey = { credentialId, prfInput, prfOutput };
		},
	);
	if (!trustedPasskey) throw new Error('No PRF output from the passkey');

	return trustedPasskey;
}
