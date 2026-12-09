import { useState } from 'react';
import { CirclePlus, Camera } from 'lucide-react';
import GetStartedCard from './GetStartedCard';
import WalletIntroMessage from './WalletIntroMessage';
import { useTenant } from '@/context/TenantContext';
import { useNavigate } from 'react-router';

const initialCards = [
	{
		id: 'add-credential',
		icon: CirclePlus,
		title: 'Add Credentials',
		description: 'View default credential offers.',
	},
	{
		id: 'add-photo-id',
		icon: Camera,
		title: 'Add Photo ID (scanned passport)',
		description: 'Use your passport to create a Photo ID.',
	},
];

const GetStartedSection = () => {
	const [cards, setCards] = useState(initialCards);
	const navigate = useNavigate();
	const { buildPath } = useTenant();
	const dismiss = (id: string) => setCards(prev => prev.filter(card => card.id !== id));

	const handleAddCredentials = () => {
		void navigate(buildPath('add'));
	};

	return (
		<section className="flex flex-col gap-4 px-4 py-8 grow min-h-80 w-full max-w-md mx-auto">
			{cards.length > 0 ? (
				<>
					<h2 className="text-lg font-medium text-lm-gray-900 dark:text-white">
						Get Started
					</h2>
					{cards.map((card) => (
					<GetStartedCard
						key={card.id}
						icon={card.icon}
						title={card.title}
						description={card.description}
						onDismiss={() => dismiss(card.id)}
						onClick={card.id === 'add-credential' ? handleAddCredentials : undefined}
					/>
				))}
			</>
			) : (
				<WalletIntroMessage />
			)}
		</section>
	);
};

export default GetStartedSection;
