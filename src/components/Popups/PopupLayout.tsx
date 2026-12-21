import React from 'react';
import Modal from 'react-modal';
import Spinner from '../Shared/Spinner';
import Header from '../Layout/Header';

export type PopupLayoutProps = {
	isOpen: boolean;
	onClose?: (() => void) | null;
	loading?: boolean;
	fullScreen?: boolean;
	children?: React.ReactNode;
	padding?: string;
	shouldCloseOnOverlayClick?: boolean;
	ariaLabelledBy?: string;
	size?: PopupSize;
};

export type PopupSize = keyof typeof SIZE_CLASS_NAMES;

const SIZE_CLASS_NAMES = {
	md: 'w-[min(500px,100%_-_2rem)]',
	lg: 'w-[min(640px,100%_-_2rem)]',
} as const;

const PopupLayout = ({
	isOpen,
	onClose = null,
	loading = false,
	fullScreen = false,
	children,
	padding = 'p-4',
	shouldCloseOnOverlayClick = true,
	ariaLabelledBy = undefined,
	size = 'md',
}: PopupLayoutProps): React.ReactElement | null => {

	if (!isOpen) return null;

	if (loading) {
		return (
			<Modal
				isOpen={true}
				className="absolute inset-0 flex items-center justify-center"
				overlayClassName="fixed inset-0 bg-lm-gray-900/50 dark:bg-dm-gray-500/50 flex items-center justify-center z-50"
				bodyOpenClassName="overflow-hidden"
			>
				<Spinner />
			</Modal>
		);
	}

	const panelClassName = fullScreen
		? 'flex flex-col space-between w-full h-full'
		: `${SIZE_CLASS_NAMES[size]} max-h-[90vh] rounded-lg shadow-lg m-4`;

	return (
		<Modal
			isOpen={isOpen}
			aria={ariaLabelledBy ? { labelledby: ariaLabelledBy } : undefined}
			onRequestClose={onClose ?? undefined}
			className={`relative overflow-y-auto overflow-x-hidden bg-lm-gray-100 dark:bg-dm-gray-900 border border-lm-gray-400 dark:border-dm-gray-600 ${panelClassName}`}
			overlayClassName={`fixed inset-0  flex items-center justify-center ${fullScreen ? 'z-50' : 'bg-lm-gray-900/50 dark:bg-dm-gray-500/50 backdrop-blur-xs z-50'}`}
			bodyOpenClassName="overflow-hidden"
			shouldCloseOnOverlayClick={shouldCloseOnOverlayClick}
		>

			<div className={fullScreen ? 'h-full' : ''}>
				{fullScreen && <Header />}
				<div className={`${padding} ${fullScreen ? 'px-6 pt-6 pb-20 flex flex-col justify-between' : ''}`}>
					{children}
				</div>
			</div>
		</Modal>
	);
};

export default PopupLayout;
