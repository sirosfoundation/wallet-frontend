interface FilterButtonProps {
	label: string;
	active: boolean;
	onClick: () => void;
}

const FilterButton = ({ label, active, onClick }: FilterButtonProps) => {
	return (
		<button
			type="button"
			onClick={onClick}
			aria-pressed={active}
			className={`px-6 py-1 rounded-full border border-lm-gray-100 dark:border-dm-gray-700 text-sm font-medium cursor-pointer ${active ? 'bg-[#7c96bf] text-white' : 'text-lm-gray-900 dark:text-white hover:bg-lm-gray-100 dark:hover:bg-dm-gray-700'}`}
		>
			{label}
		</button>
	);
};

export default FilterButton;
