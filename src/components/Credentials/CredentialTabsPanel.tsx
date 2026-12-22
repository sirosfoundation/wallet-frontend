import { FC, useState } from 'react';
import CredentialTabs, { CredentialTab } from './CredentialTabs';

export const CredentialTabsPanel: FC<{
	tabs: CredentialTab[];
	defaultTab?: number;
}> = ({ tabs, defaultTab = 0 }) => {
	const [activeTab, setActiveTab] = useState(defaultTab);

	return (
		<>
			<CredentialTabs
				tabs={tabs}
				activeTab={activeTab}
				onTabChange={setActiveTab}
			/>
			<div className="py-2">{tabs[activeTab].component}</div>
		</>
	);
};

export default CredentialTabsPanel;
