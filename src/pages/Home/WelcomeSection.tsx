import { Wallet, Users, TriangleAlert, Info } from 'lucide-react';
import ActionTile from '@/components/Shared/ActionTile';
import AttentionBanner from './AttentionBanner';
import { useNavigate } from 'react-router';
import { useTenant } from '@/context/TenantContext';
import { useContext, useState } from 'react';
import SessionContext from '@/context/SessionContext';

type Greeting = 'Welcome!' | 'Hello!' | 'Good Morning!' | 'Good Afternoon!' | 'Good Evening!';

function getGreeting(isNewAccount: boolean, date: Date = new Date()): Greeting {
	const hour = date.getHours();
	if (isNewAccount) return 'Welcome!';
	if (hour < 5) return 'Hello!';
	if (hour < 12) return 'Good Morning!';
	if (hour < 18) return 'Good Afternoon!';
	if (hour < 22) return 'Good Evening!';
	return 'Hello!';
}

const attentionBannerMessages = [
	{
		id: 'warning',
		icon: TriangleAlert,
		message: '1 credential needs attention',
	},
	{
		id: 'attention',
		icon: Info,
		message: 'You have renewed your credential, but information has been changed. Please review it.',
	},
	{
		id: 'few-uses-left',
		icon: TriangleAlert,
		message: 'You have few uses left on 1 credential. Please review it.',
	}
];

const WelcomeSection = () => {
	const { api } = useContext(SessionContext);
	const isNewAccount = api.getSession()?.authenticationType === 'signup';
	const greeting = getGreeting(isNewAccount);
	const navigate = useNavigate();
	const { buildPath } = useTenant();
	const [banner] = useState(() => attentionBannerMessages[Math.floor(Math.random() * attentionBannerMessages.length)]);
	
	return (
		<section className="px-8 pt-4 pb-8 siros-vertical-gradient">
			<div className="flex flex-col gap-6 w-full max-w-md mx-auto">
				<h1 className="text-[27px] font-bold text-white">
					{greeting}
				</h1>
				{banner && (
					<AttentionBanner
						message={banner.message}
						icon={banner.icon}
						onClick={() => {}}
					/>
				)}
				<div className="grid grid-cols-2 gap-8">
					<ActionTile
						icon={Wallet}
						label="Manage Credentials"
						onClick={() => void navigate(buildPath('manage-credentials'))}
					/>
					<ActionTile
						icon={Users}
						label="Share In-Person"
						onClick={() => void navigate(buildPath('share/in-person'))}
					/>
				</div>
			</div>
		</section>
	);
};

export default WelcomeSection;
