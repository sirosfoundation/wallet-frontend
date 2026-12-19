import React, { useEffect, useState, useContext, Suspense } from "react";
import { useLocation, useNavigate } from "react-router";
import StatusContext from "../context/StatusContext";
import SessionContext from "../context/SessionContext";
import { useSessionStorage } from "@/hooks/useStorage";
import { usePrivateData } from "@/hooks/usePrivateData";
import { getKnownUser } from "@/lib/known-users";
import { UserAuthPopup } from "@/components/Popups/UserAuthPopup";
import { parseOIDFlowCallbackUrl } from "@/lib/openid-flow/utils/oidFlowCallbackUrl";
import { useTenant } from "@/context/TenantContext";

export const UriHandlerProvider = ({ children }: React.PropsWithChildren) => {
	const { isOnline } = useContext(StatusContext);

	const { isLoggedIn, api, logout } = useContext(SessionContext);
	const { privateData, isOpen, needsPasskey } = usePrivateData();

	const location = useLocation();
	const [url, setUrl] = useState(window.location.href);

	const navigate = useNavigate();
	const { buildPath } = useTenant();

	const [synced, setSynced] = useState(false);
	const [latestIsOnlineStatus, setLatestIsOnlineStatus,] = api.useClearOnClearSession(useSessionStorage('latestIsOnlineStatus', null));

	useEffect(() => {
		if (window.location.search !== '') {
			setSynced(false);
		}
	}, [location]);

	useEffect(() => {
		if (latestIsOnlineStatus === false && isOnline === true && isOpen) {
			void privateData.refresh();
		}
		if (isLoggedIn) {
			setLatestIsOnlineStatus(isOnline);
		} else {
			setLatestIsOnlineStatus(null);
		}
	}, [
		isLoggedIn,
		isOnline,
		isOpen,
		latestIsOnlineStatus,
		setLatestIsOnlineStatus,
		privateData,
	]);

	useEffect(() => {
		if (!isOpen) {
			setSynced(false);
		}
	}, [isOpen]);

	// Callbacks are handled only after the refresh, so that they see the
	// changes made on other devices.
	useEffect(() => {
		if (!isOpen || synced) return;

		(async () => {
			await privateData.refresh();
			setSynced(true);
		})();
	}, [isOpen, synced, privateData]);

	useEffect(() => {
		if (synced === true && window.location.search !== '') {
			setUrl(window.location.href);
		}
	}, [synced, setUrl, location]);

	// Listen for URL changes to handle incoming OpenID flow callbacks
	useEffect(() => {
		const u = new URL(url);

		if (u.pathname.endsWith('/cb')) {
			return;
		}

		const result = parseOIDFlowCallbackUrl(u);
		if (['oid4vci', 'oid4vp'].includes(result.protocol)) {
			const target = buildPath(`cb?${result.url.searchParams.toString()}`);
			setUrl(new URL(target, window.location.origin).href);
			navigate(target);
		}
	}, [url, navigate, buildPath]);

	// A login with a passkey opens the server copy again, which merges it
	// and clears `needsPasskey`.
	const userToReauthenticate = needsPasskey
		? getKnownUser(window.localStorage, api.getSession().uuid)
		: null;

	return (
		<Suspense fallback={null}>
			{children}
			{userToReauthenticate &&
				<UserAuthPopup
					user={userToReauthenticate}
					message={{ description: 'syncPopup.description' }}
					onSuccess={() => {}}
					onDismiss={logout}
					onLogout={logout}
				/>
			}
		</Suspense>
	);
}
