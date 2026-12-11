import { useState, useContext } from 'react';
import PlusButton from '@/components/Shared/PlusButton';
import { Plus } from 'lucide-react';
import { useNavigate } from 'react-router';
import { useTenant } from '@/context/TenantContext';
import { H1 } from '@/components/Shared/Heading';
import CredentialsContext from '@/context/CredentialsContext';
import CredentialGridCard from '@/components/Credentials/CredentialGridCard';
import { CredentialCardSkeleton } from '@/components/Skeletons';
import SearchInput from '@/components/Inputs/SearchInput';
import FilterButton from '@/components/Shared/FilterButton';

type Filter = 'all' | 'needs-attention';

const filters: { id: Filter; label: string }[] = [
	{ id: 'all', label: 'All' },
	{ id: 'needs-attention', label: 'Needs Attention' }
];

const ManageCredentials = () => {
	const [activeFilter, setActiveFilter] = useState<Filter>('all');
	const { vcEntityList, latestCredentials } = useContext(CredentialsContext);
	const count = vcEntityList?.length;
	const navigate = useNavigate();
	const { buildPath } = useTenant();

	return (
		<div className="px-6 sm:px-12 w-full">
			<H1 heading="Manage Credentials" />
			<div className="my-4">
				<SearchInput placeholder="Search credentials..." searchCallback={() => {}}/>
			</div>
			<div className="flex gap-2">
				{filters.map((filter) => (
					<FilterButton
						key={filter.id}
						label={filter.id === 'all' && count !== undefined ? `${filter.label} (${count})` : filter.label}
						active={activeFilter === filter.id}
						onClick={() => setActiveFilter(filter.id)}
					/>
				))}
			</div>
			<div className="flex flex-col gap-4 pt-16">
				{vcEntityList === null ? (
					<CredentialCardSkeleton />
				) : vcEntityList.length === 0 ? (
					<p className="text-center text-gray-500">
						You have no credentials yet.
					</p>
				) : (
					vcEntityList.map((vcEntity) => (
						<CredentialGridCard
							key={vcEntity.batchId}
							vcEntity={vcEntity}
							latestCredentials={latestCredentials}
							fixedRatio={true}
							onClick={() => void navigate(buildPath(`credential/${vcEntity.batchId}`))}
						/>
					))
				)}
			</div>
			<PlusButton
				icon={Plus}
				label="Add Credential"
				onClick={() => void navigate(buildPath('add'))}
			/>
		</div>
	);
};

export default ManageCredentials;
