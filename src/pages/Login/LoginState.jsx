import React, { useCallback, useContext, useState } from 'react';
import { useNavigate, useLocation, Navigate } from 'react-router';
import { Trans, useTranslation } from 'react-i18next';
import { logger } from '@/logger';

import SessionContext from '@/context/SessionContext';
import { useTenant } from '@/context/TenantContext';

import Button from '../../components/Buttons/Button';
import AuthLayout from '../../components/Auth/AuthLayout';
import checkForUpdates from '../../offlineUpdateSW';
import ConnectionStatusIcon from '../../components/Layout/Navigation/ConnectionStatusIcon';
import { UserLock } from 'lucide-react';
import { UserId } from '@/api/types';
import { fromBase64Url } from '@/lib/utils';

const WebauthnLogin = ({
	filteredUser,
}) => {
	const { api, keystore } = useContext(SessionContext);
	const [error, setError] = useState('');
	const navigate = useNavigate();
	const location = useLocation();
	const from = location.search || '/';
	const { t } = useTranslation();
	const { buildPath, effectiveTenantId } = useTenant();

	const [isSubmitting, setIsSubmitting] = useState(false);

	const onLogin = useCallback(
		async (cachedUser) => {
			// Pass the tenantId from URL path to ensure proper tenant-scoped login
			const result = await api.loginWebauthn(keystore, async () => false, [], cachedUser && UserId.fromUserHandle(fromBase64Url(cachedUser.userHandleB64u)).id, effectiveTenantId);
			if (result.ok === true) {
				const params = new URLSearchParams(from);
				params.append('authenticated', 'true');
				navigate(`?${params.toString()}`, { replace: true });

			} else {
				const err = result.error;


				// Using a switch here so the t() argument can be a literal, to ease searching
				switch (err) {
					case 'loginKeystoreFailed':
						setError(t('loginSignup.loginKeystoreFailed'));
						break;

					case 'passkeyInvalid':
						setError(t('loginSignup.passkeyInvalid'));
						break;

					case 'passkeyLoginFailedTryAgain':
						setError(t('loginSignup.passkeyLoginFailedTryAgain'));
						break;

					case 'passkeyLoginFailedServerError':
						setError(t('loginSignup.passkeyLoginFailedServerError'));
						break;

					case 'userNotFound':
						setError(t('loginSignup.userNotFound'));
						break;

					case 'passkeyNotAccepted':
						setError(t('loginSignup.passkeyNotAccepted'));
						break;

					case 'oidcTokenExpired':
						setError(t('oidcGate.errorExpired'));
						break;

					case 'x-private-data-etag':
						setError(t('loginSignup.privateDataConflict'));
						break;

					case 'unsupportedVersion':
						setError(t('loginSignup.unsupportedVersion'));
						break;

					default:
						setError(t('loginSignup.passkeyLoginFailedServerError'));
						break;
				}
			}
		},
		[api, keystore, navigate, t, from, effectiveTenantId],
	);

	const onLoginCachedUser = async (cachedUser) => {
		setError('');
		setIsSubmitting(true);
		try {
			await onLogin(cachedUser);
		} finally {
			setIsSubmitting(false);
			checkForUpdates();
		}
	};

	return (
		<>
			<ul className=" p-2">
				<div className='flex flex-row gap-4 justify-center mr-2'>
					<Button
						id="cancel-login-state"
						onClick={() => navigate(buildPath())}
						disabled={isSubmitting}
						additionalClassName='w-full'
					>
						{t('common.cancel')}
					</Button>
					<Button
						id={`${isSubmitting ? 'submitting' : 'continue'}-login-state`}
						onClick={() => onLoginCachedUser(filteredUser)}
						variant="primary"
						disabled={isSubmitting}
						additionalClassName='w-full'
					>
						<UserLock className="inline text-xl mr-2" />
						{isSubmitting
							? t('loginSignup.submitting')
							: t('common.continue')}
					</Button>
				</div>
			</ul>
			{error && <div className="text-lm-red dark:text-dm-red pt-2">{error}</div>}
		</>
	);
};

const LoginState = () => {
	const { isLoggedIn, keystore } = useContext(SessionContext);
	const { t } = useTranslation();
	const location = useLocation();
	const { buildPath } = useTenant();

	const cachedUsers = keystore.getCachedUsers();
	const from = location.search || '/';

	const getfilteredUser = () => {
		const queryParams = new URLSearchParams(from);
		const state = queryParams.get('state');
		const user = queryParams.get('user');
		const authenticated = queryParams.get('authenticated');
		if (user) {
			return [cachedUsers.find((u) => u.userHandleB64u === user), true, authenticated === 'true'];
		}
		if (state) {
			try {
				logger.debug('state', state);
				const decodedState = atob(state);
				const stateObj = JSON.parse(decodedState);
				return [cachedUsers.find(user => user.userHandleB64u === stateObj.userHandleB64u), false, authenticated === 'true'];
			} catch (error) {
				logger.error('Error decoding state:', error);
			}
		}

		return [null, false, authenticated === 'true'];
	};
	const [filteredUser, forceAuthenticate, authenticated] = getfilteredUser();

	if (!filteredUser) {
		return <Navigate to={buildPath('login')} replace />;
	} else if ((isLoggedIn && !forceAuthenticate) || (forceAuthenticate === true && authenticated)) {
		return <Navigate to={`${buildPath()}${window.location.search}`} replace />;
	}

	return (
		<AuthLayout
			headingKey="loginState.welcomeBackMessage"
			title={`${t('loginState.title')} ${filteredUser.displayName}`}
			cornerLeft={<ConnectionStatusIcon backgroundColor="light" />}
		>
			<p className="text-sm text-center text-lm-gray-800 dark:text-dm-gray-200 mb-2">
				<Trans i18nKey="loginState.message" components={{ strong: <strong /> }} />
			</p>

			<WebauthnLogin filteredUser={filteredUser} />

		</AuthLayout>
	);

};

export default LoginState;
