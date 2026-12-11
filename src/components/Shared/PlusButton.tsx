import { type LucideIcon } from 'lucide-react';

interface PlusButtonProps {
	icon: LucideIcon;
	label: string;
	onClick: () => void;
}

const PlusButton = ({ icon: Icon, label, onClick }: PlusButtonProps) => {
	return (
		<button
			type="button"
			aria-label={label}
			title={label}
			className="fixed bottom-24 right-6 z-30 flex items-center justify-center w-12 h-12 rounded-full bg-primary text-white shadow-lg cursor-pointer active:scale-95 transition"
			onClick={onClick}
		>
			<Icon size={28} aria-hidden="true" />
		</button>
	);
};

export default PlusButton;
