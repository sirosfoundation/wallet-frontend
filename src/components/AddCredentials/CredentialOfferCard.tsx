import { type LucideIcon } from 'lucide-react';

interface CredentialOfferCardProps {
	icon: LucideIcon;
	name: string;
	format?: string;
	issuer: string;
	onClick: () => void;
	disabled?: boolean;
}

const CredentialOfferCard = ({ icon: Icon, name, format, issuer, onClick, disabled = false }: CredentialOfferCardProps) => {
	return (
		<button
			type="button"
			className={`flex items-start gap-3 p-3 w-full border border-lm-gray-600 dark:border-dm-gray-400 bg-lm-gray-50 dark:bg-dm-gray-800 text-left text-lm-gray-900 dark:text-white shadow-sm rounded-lg cursor-pointer ${disabled ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer hover:bg-lm-gray-100 dark:hover:bg-dm-gray-700'}`}
			onClick={onClick}
			disabled={disabled}
		>
			<span className="flex items-center justify-center shrink-0 w-10 h-10 rounded-sm bg-[#e5eefd] dark:bg-dm-gray-600 border border-lm-gray-300 dark:border-dm-gray-600">
				<Icon
					size={22}
					className="text-primary dark:text-white"
					aria-hidden="true"
				/>
			</span>
			<span className="flex flex-col min-w-0">
				<span className="font-medium">
					{name}
				</span>
				{format &&
					<span className="text-sm text-gray-500">
						{format}
					</span>
				}
				<span className="mt-1.5 max-w-full rounded-sm truncate self-start px-2 py-0.5 text-xs font-semibold bg-lm-gray-200 dark:bg-dm-gray-700 text-gray-500 dark:text-white">
					{issuer}
				</span>
			</span>
		</button>
	);
};

export default CredentialOfferCard;
