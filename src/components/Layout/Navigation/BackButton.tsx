import { useNavigate } from 'react-router';
import { ArrowLeft } from 'lucide-react';

interface BackButtonProps {
	label?: string;
	onClick?: () => void;
}

const BackButton = ({ onClick, label = 'Back' }: BackButtonProps) => {
	const navigate = useNavigate();

	const handleClick = () => {
		if (onClick) {
			onClick();
		} else {
			void navigate(-1);
		}
	};
	return (
		<div className="fixed bottom-0 inset-x-0 z-40 px-4 pt-2 pb-3 bg-lm-gray-100 dark:bg-dm-gray-900 border-t border-lm-gray-300 dark:border-dm-gray-700">
			<button
				type="button"
				onClick={handleClick}
				className="flex items-center justify-center gap-2 w-full max-w-md mx-auto py-2.5 rounded-lg bg-lm-gray-50 border border-lm-gray-600 dark:border-dm-gray-600 shadow-sm text-sm font-medium text-lm-gray-900 dark:text-white"
			>
				<ArrowLeft size={18} aria-hidden="true" />
				{label}
			</button>
		</div>
	);
};

export default BackButton;
