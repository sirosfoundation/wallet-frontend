import React, { useState } from 'react';
import { useLocation } from 'react-router';
import { useTenant } from '@/context/TenantContext';
import Sidebar from '../Layout/Navigation/Sidebar';
import WelcomeTourGuide from '../WelcomeTourGuide/WelcomeTourGuide';
import BottomNav from './Navigation/BottomNav';
import Header from './Header';
import NativeBottomNav from './Navigation/NativeBottomNav';
import MobileHeader from './MobileHeader';

const Layout = ({ children }) => {
	const [isOpen, setIsOpen] = useState(false);
	const toggleSidebar = () => setIsOpen(!isOpen);
	const location = useLocation();
	const { buildPath } = useTenant();
	const isHome = location.pathname === buildPath();
	const pagesWithBackButton = ['add/scan-qr', 'share/in-person/tap'];
	const hideBottomNav = pagesWithBackButton.some((path) => location.pathname === buildPath(path));

	if (window.nativeWrapper) {
		return (
			<div className="flex flex-col min-h-dvh bg-lm-gray-100 dark:bg-dm-gray-900">
				<MobileHeader menuOpen={isOpen} />
				<Sidebar isOpen={isOpen} toggle={toggleSidebar} />
				<main className={`${isOpen ? "hidden" : "flex"} flex-col grow pb-20 ${isHome ? '' : 'pt-4'}`}>
					{children}
				</main>
				{!hideBottomNav && <NativeBottomNav menuOpen={isOpen} onMenuClick={toggleSidebar} />}
			</div>
		);
	}

	return (
		<div className="flex justify-end min-h-dvh flex-col md:flex-row bg-lm-gray-100 dark:bg-dm-gray-900">
			<Sidebar isOpen={isOpen} toggle={toggleSidebar} />

			{/* Header */}
			{!isOpen && <Header />}

			<div className={`w-full md:w-3/5 ${isOpen ? "hidden md:flex" : "flex"} flex-col grow `}>
				{/* Content */}
				<div className="w-full grow bg-lm-gray-100 dark:bg-dm-gray-900 py-6 md:mt-0 md:pt-6">
					{children}
				</div>
			</div>

			{/* Bottom Nav menu */}
			<BottomNav isOpen={isOpen} toggle={toggleSidebar} />
			<WelcomeTourGuide toggleMenu={toggleSidebar} isOpen={isOpen} />
		</div>
	);
};

export default Layout;
