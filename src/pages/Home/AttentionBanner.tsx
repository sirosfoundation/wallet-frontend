import { ChevronRight, type LucideIcon } from 'lucide-react';

interface AttentionBannerProps {
	icon: LucideIcon;
	message: string;
	onClick?: () => void;
}

const AttentionBanner = ({ icon: Icon, message, onClick }: AttentionBannerProps) => {
	return (
		<button
			type="button"
			onClick={onClick}
			className="flex items-center gap-3 w-full p-4 rounded-lg shadow-sm border-2 border-lm-orange bg-lm-gray-50 dark:bg-dm-gray-800 text-lm-gray-900 dark:text-white cursor-pointer text-left hover:bg-lm-gray-200 dark:hover:bg-dm-gray-700"
		>
			<Icon
				size={36}
				className="text-lm-orange shrink-0"
				aria-hidden="true"
			/>
			<span className="flex-1 font-medium text-base">
				{message}
			</span>
			<ChevronRight
				size={24}
				className="shrink-0"
				aria-hidden="true"
			/>
		</button>
	);
};
export default AttentionBanner;
