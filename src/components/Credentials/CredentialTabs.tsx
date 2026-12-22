import { FC, ReactNode } from 'react';

export type CredentialTab = { label: string; component: ReactNode };

export const CredentialTabs: FC<{
	tabs: CredentialTab[];
	activeTab: number;
	onTabChange: (index: number) => void;
}> = ({ tabs, activeTab, onTabChange }) => {
	if (tabs.length === 1) {
		return (
			<div className="border-b border-lm-gray-400 dark:border-dm-gray-600">
				<h2 className="py-2 font-semibold text-lm-gray-900 dark:text-dm-gray-100">
					{tabs[0].label}
				</h2>
			</div>
		);
	}

	return (
		<div className="flex space-x-4 border-b border-lm-gray-400 dark:border-dm-gray-600">
			{tabs.map((tab, index) => (
				<button
					id={`credential-tab-${index}`}
					key={tab.label}
					className={`py-2 px-4 ${activeTab === index ? 'bg-lm-gray-500 dark:bg-dm-gray-500 text-lm-gray-900 dark:text-dm-gray-100 rounded-t-lg' : 'text-lm-gray-900 dark:text-dm-gray-100 cursor-pointer'}`}
					onClick={() => onTabChange(index)}
				>
					{tab.label}
				</button>
			))}
		</div>
	);
};

export default CredentialTabs;
