import { FC, useContext, useMemo, useEffect } from 'react';
import { UserAuthPopup } from './UserAuthPopup';
import SessionContext from '@/context/SessionContext';
import { getKnownUser } from '@/lib/known-users';

export type SessionRecoveryPopupProps = {
	onLogout: () => void;
	recovery: {
		resolve: () => void;
		reject: (error: Error) => void
	};
};

export const SessionRecoveryPopup: FC<SessionRecoveryPopupProps> = ({
	recovery,
	onLogout,
}) => {
	const { api } = useContext(SessionContext);

	const recoveryUser = useMemo(() => {
		if (!recovery) return null;
		const userId = api.getSession()?.uuid;
		return userId ? getKnownUser(window.localStorage, userId) : null;
	}, [recovery, api]);

	const handleLogout = () => {
		recovery.reject(new Error('session recovery cancelled'));
		onLogout();
	};

	useEffect(() => {
		if (!recoveryUser) {
			recovery.reject(new Error('no cached user to recover'));
			onLogout();
		}
	}, [recoveryUser, recovery, onLogout]);

	if (!recoveryUser) return null;

	return (
		<UserAuthPopup
				user={recoveryUser}
				message={{ description: 'sessionRecoveryPopup.sessionExpired' }}
				onSuccess={() => {
					recovery.resolve();
				}}
				onLogout={handleLogout}
				onDismiss={handleLogout}
		/>
	);
};
