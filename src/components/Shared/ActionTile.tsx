import type { LucideIcon } from 'lucide-react';

interface ActionTileProps {
	icon: LucideIcon;
	label: string;
	onClick: () => void;
	className?: string;
}

const ActionTile = ({ icon: Icon, label, onClick, className = '' }: ActionTileProps) => {
	return (
		<button
			type="button"
			onClick={onClick}
			className={`flex flex-col items-center justify-center gap-3 aspect-square w-full p-4 shadow-sm rounded-xl bg-lm-gray-50 dark:bg-dm-gray-800 border border-lm-gray-600 dark:border-dm-gray-400 text-lm-gray-900 dark:text-white cursor-pointer transition-colors hover:bg-lm-gray-200 dark:hover:bg-dm-gray-700 ${className}`}
		>
			<Icon
				size={42}
				strokeWidth={1.5}
				className="text-primary dark:text-white"
				aria-hidden="true"
			/>
			<span className="text-base text-center leading-tight">
				{label}
			</span>
		</button>
	);
};

export default ActionTile;
