import { type LucideIcon } from 'lucide-react';

interface NativeBottomNavItemProps {
	icon: LucideIcon;
	label: string;
	active?: boolean;
	onClick?: () => void;
}

const NativeBottomNavItem = ({ icon: Icon, label, active = false, onClick }: NativeBottomNavItemProps) => {
	return (
		<button
			type="button"
			onClick={onClick}
			aria-current={active ? 'page' : undefined}
			className={`flex flex-col items-center justify-center gap-1 min-w-16 min-h-12 px-3 py-1 rounded-lg cursor-pointer transition-colors text-lm-gray-900 dark:text-white`}
		>
			<Icon
				size={26}
				strokeWidth={active ? 2.25 : 1.75}
				aria-hidden="true"
			/>
			<span className="text-xs">
				{label}
			</span>
		</button>
	);
};
export default NativeBottomNavItem;
