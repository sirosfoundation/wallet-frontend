import React, { useEffect, useState, useContext, Suspense } from "react";
import { useLocation, useNavigate } from "react-router";
import StatusContext from "../context/StatusContext";
import { logger } from "@/logger";
import SessionContext from "../context/SessionContext";
import { useTranslation } from "react-i18next";
import SyncPopup from "@/components/Popups/SyncPopup";
import { useSessionStorage } from "@/hooks/useStorage";
import { parseOIDFlowCallbackUrl } from "@/lib/openid-flow/utils/oidFlowCallbackUrl";
import { useTenant } from "@/context/TenantContext";

export const UriHandlerProvider = ({ children }: React.PropsWithChildren) => {
	const { isOnline } = useContext(StatusContext);

	const { isLoggedIn, api, keystore, logout } = useContext(SessionContext);
	const { syncPrivateData } = api;
	const { getUserHandleB64u, getCalculatedWalletState } = keystore;

	const location = useLocation();
	const [url, setUrl] = useState(window.location.href);

	const [showSyncPopup, setSyncPopup] = useState<boolean>(false);
	const [textSyncPopup, setTextSyncPopup] = useState<{ description: string }>({ description: "" });

	const { t } = useTranslation();
	const navigate = useNavigate();
	const { buildPath } = useTenant();

	const userHandle = isLoggedIn ? getUserHandleB64u() : null;
	const [synced, setSynced] = useState(false);
	const [latestIsOnlineStatus, setLatestIsOnlineStatus,] = api.useClearOnClearSession(useSessionStorage('latestIsOnlineStatus', null));

	useEffect(() => {
		const params = new URLSearchParams(window.location.search);
		if (window.location.search !== '' && params.get('sync') !== 'fail') {
			setSynced(false);
		}
	}, [location]);

	useEffect(() => {
		if (latestIsOnlineStatus === false && isOnline === true && userHandle) {
			api.syncPrivateData(userHandle, keystore);
		}
		if (isLoggedIn) {
			setLatestIsOnlineStatus(isOnline);
		} else {
			setLatestIsOnlineStatus(null);
		}
	}, [
		api,
		isLoggedIn,
		isOnline,
		latestIsOnlineStatus,
		setLatestIsOnlineStatus,
		userHandle,
		keystore
	]);

	useEffect(() => {
		if (!isLoggedIn) {
			setSynced(false);
		}
	}, [isLoggedIn]);

	useEffect(() => {
		if (!getCalculatedWalletState || !userHandle || !syncPrivateData) {
			return;
		}
		const params = new URLSearchParams(location.search);
		if (synced === false && getCalculatedWalletState() && params.get('sync') !== 'fail') {
			logger.debug("Actually syncing...");
			(async () => {
				const r = await syncPrivateData(userHandle, keystore);
				if (!r.ok) {
					return;
				}
				setSynced(true);
			})();
		}

	}, [userHandle, synced, setSynced, getCalculatedWalletState, syncPrivateData, location.search, keystore]);

	useEffect(() => {
		if (synced === true && window.location.search !== '') {
			setUrl(window.location.href);
		}
	}, [synced, setUrl, location]);

	useEffect(() => {
		const params = new URLSearchParams(window.location.search);
		if (synced === true && params.get('sync') === 'fail') {
			setSynced(false);
		}
		else if (params.get('sync') === 'fail' && synced === false) {
			setTextSyncPopup({ description: 'syncPopup.description' });
			setSyncPopup(true);
		} else {
			setSyncPopup(false);
		}
	}, [location, t, synced]);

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

	return (
		<Suspense fallback={null}>
			{children}
			{showSyncPopup &&
				<SyncPopup message={textSyncPopup}
					onClose={() => {
						setSyncPopup(false);
						logout();
					}}
				/>
			}
		</Suspense>
	);
}
