// MessagePopup.js
import React from 'react';
import { logger } from '@/logger';
import { useLocation, useNavigate } from 'react-router';
import { getKnownUserByHandle, type KnownUser } from '@/lib/known-users';
import { UserAuthPopup } from './UserAuthPopup';

const SyncPopup = ({ message, onClose }) => {
	const navigate = useNavigate();

	const location = useLocation();

	const from = location.search || '/';

	const getfilteredUser: () => [KnownUser | null, boolean, boolean] = () => {
		const queryParams = new URLSearchParams(from);
		const state = queryParams.get('state');
		const user = queryParams.get('user');
		const authenticated = queryParams.get('authenticated');
		if (user) {
			return [getKnownUserByHandle(window.localStorage, user), true, authenticated === 'true'];
		}
		if (state) {
			try {
				const decodedState = atob(state);
				const stateObj = JSON.parse(decodedState);
				return [getKnownUserByHandle(window.localStorage, stateObj.userHandleB64u), false, authenticated === 'true'];
			} catch (error) {
				logger.error('Error decoding state:', error);
			}
		}

		return [null, false, authenticated === 'true'];
	};
	const [filteredUser] = getfilteredUser();

	const handleSuccess = () => {
		const params = new URLSearchParams(window.location.search);
		params.delete('user');
		params.delete('sync');
		navigate(`${window.location.pathname}?${params.toString()}`, { replace: true });
	}

	if (!filteredUser) {
		return;
	}

	return (
		<UserAuthPopup
			user={filteredUser}
			message={message}
			onSuccess={handleSuccess}
			onDismiss={onClose}
			onLogout={onClose}
		/>
	);
};

export default SyncPopup;
