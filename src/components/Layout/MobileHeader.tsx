import { useContext } from 'react';
import { useLocation } from 'react-router';
import { useTranslation } from 'react-i18next';
import { Wallet } from 'lucide-react';
import { useTenant } from '@/context/TenantContext';
import SessionContext from '@/context/SessionContext';
import Logo from '../Logo/Logo';

interface MobileHeaderProps {
	menuOpen: boolean;
} 

const MobileHeader = ({ menuOpen }: MobileHeaderProps) => {
	const { t } = useTranslation();
	const { api } = useContext(SessionContext);
	const { username, displayName } = api.getSession();
	const { buildPath } = useTenant();
	const location = useLocation();
	const isHome = location.pathname === buildPath() && !menuOpen;

	const headerColors = isHome ? 'bg-primary text-white' : 'bg-lm-gray-50 dark:bg-dm-gray-900 text-lm-gray-900 dark:text-white';

	return (
		<header className={`flex items-center justify-between px-4 py-3 ${headerColors}`}>
			<div className="flex items-center gap-2">
				<Logo clickable={false} imgClassName="w-7" />
				<span className="text-sm font-bold">
					{t('common.walletName')}
				</span>
			</div>
			<div className="flex items-center gap-2">
				<Wallet size={24} strokeWidth={1.5} aria-hidden="true" />
				<span className="text-sm font-medium">
					{displayName || username}
				</span>
			</div>
		</header>
	);
};

export default MobileHeader;
