import React from 'react';
import { CircleXIcon, InfoIcon, TriangleAlertIcon, X } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import Button from '@/components/Buttons/Button';

export type NotificationBannerProps = {
	id: string;
	level: NotificationBannerLevel;
	children: React.ReactNode;
	onClose?: () => void;
	action?: NotificationBannerAction;
};

export type NotificationBannerLevel = 'info' | 'warning' | 'error';

export type NotificationBannerAction = { label: string; onClick: () => void };

// Intentionally duplicated from the credential status themes: the two sets
// drift independently for now. Unifying them is tracked separately.
const LEVEL_STYLES: Record<
	NotificationBannerLevel,
	{ Icon: LucideIcon; panelClassName: string; iconClassName: string }
> = {
	info: {
		Icon: InfoIcon,
		panelClassName: 'border-lm-blue dark:border-dm-blue bg-lm-blue/10 dark:bg-dm-blue/10',
		iconClassName: 'text-lm-blue dark:text-dm-blue',
	},
	warning: {
		Icon: TriangleAlertIcon,
		panelClassName: 'border-lm-orange dark:border-dm-orange bg-lm-orange-bg/10 dark:bg-dm-orange-bg/10',
		iconClassName: 'text-lm-orange dark:text-dm-orange',
	},
	error: {
		Icon: CircleXIcon,
		panelClassName: 'border-lm-red dark:border-dm-red bg-lm-red-dark/10 dark:bg-dm-red-dark/10',
		iconClassName: 'text-lm-red dark:text-dm-red',
	},
};

export default function NotificationBanner({
	id,
	level,
	children,
	onClose,
	action,
}: Readonly<NotificationBannerProps>): React.ReactElement {
	const { Icon, panelClassName, iconClassName } = LEVEL_STYLES[level];

	return (
		<div className="px-6 sm:px-12 w-full">
			<div
				className={`${panelClassName} border text-lm-gray-900 dark:text-white shadow-sm p-4 rounded-lg mb-4 flex items-center`}
			>
				<div className="mr-4">
					<Icon size={24} className={iconClassName} />
				</div>
				<div className="grow">
					<p className="text-sm">{children}</p>
				</div>
				{action && (
					<Button
						id={`${id}-action`}
						variant="outline"
						onClick={action.onClick}
					>
						{action.label}
					</Button>
				)}
				{onClose && (
					<button id={`close-${id}`} className="ml-2" onClick={onClose}>
						<X size={20} />
					</button>
				)}
			</div>
		</div>
	);
}
