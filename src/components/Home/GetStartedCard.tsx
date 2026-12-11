import { X, type LucideIcon } from 'lucide-react';

interface GetStartedCardProps {
	icon: LucideIcon;
	title: string;
	description: string;
	onClick?: () => void;
	onDismiss?: () => void;
}

const GetStartedCard = ({ icon: Icon, title, description, onClick, onDismiss }: GetStartedCardProps) => {
	return (
		<div className="flex items-center gap-3 w-full p-3 rounded-lg shadow-sm bg-lm-gray-200 dark:bg-dm-gray-800 border border-lm-gray-700 dark:border-dm-gray-400 text-lm-gray-900 dark:text-white">
			<button
				type="button"
				onClick={onClick}
				className="flex flex-1 items-center gap-3 text-left cursor-pointer"
			>
				<span className="flex items-center justify-center shrink-0 w-12 h-12 rounded-lg bg-[#e5eefd] dark:bg-dm-gray-700">
					<Icon size={28} className="text-primary dark:text-white" aria-hidden="true" />
				</span>
				<span className="flex flex-col">
					<span className="font-semibold">{title}</span>
					<span className="text-sm text-lm-gray-700 dark:text-dm-gray-300">{description}</span>
				</span>
			</button>
			<button
				type="button"
				onClick={onDismiss}
				aria-label={`Dismiss ${title}`}
				className="shrink-0 flex items-center justify-center w-10 h-10 rounded-full cursor-pointer hover:bg-lm-gray-200 dark:hover:bg-dm-gray-700"
			>
				<X size={22} aria-hidden="true" />
			</button>
		</div>
	);
};
export default GetStartedCard;
