import { House, Menu, ScanQrCode } from 'lucide-react';
import { useTenant } from '@/context/TenantContext';
import { useLocation, useNavigate } from 'react-router';
import NativeBottomNavItem from './NativeBottomNavItem';

interface NativeBottomNavProps {
	menuOpen?: boolean;
	onMenuClick?: () => void;
}

const NativeBottomNav = ({ menuOpen = false, onMenuClick }: NativeBottomNavProps) => {
	const { buildPath } = useTenant();
	const location = useLocation();
	const navigate = useNavigate();

	const homePath = buildPath();
	const isHome = location.pathname === homePath && !menuOpen;

	const goHome = () => {
		if (menuOpen) onMenuClick?.();
		void navigate(homePath);
	};

	return (
		<nav
			aria-label="Main navigation"
			className="fixed bottom-0 z-40 flex justify-around items-center inset-x-0 px-4 pt-2 pb-3 bg-lm-gray-50 dark:bg-dm-gray-900 border-t border-lm-gray-400 dark:border-dm-gray-600"
		>
			<NativeBottomNavItem icon={House} label="Home" active={isHome} onClick={goHome} />
			<NativeBottomNavItem icon={ScanQrCode} label="Scan" onClick={() => void navigate(buildPath('add/scan-qr'))} />
			<NativeBottomNavItem icon={Menu} label="Menu" active={menuOpen} onClick={onMenuClick} />
		</nav>
	);
};
export default NativeBottomNav;
