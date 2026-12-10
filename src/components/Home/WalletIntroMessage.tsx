import { IdCard } from 'lucide-react';
import { ScanQrIcon, CreditCardCheckIcon } from '@/components/Shared/CustomIcons';
import { useState } from 'react';
import type { ComponentType } from 'react';

type IconComponent = ComponentType<{ size?: number; strokeWidth?: number; className?: string; 'aria-hidden'?: boolean | 'true' | 'false' }>;

const walletMessages = [
	{
		id: 'intro',
		icon: IdCard as IconComponent,
		message: 'Your digital wallet lets you manage and share personal identity credentials securely and safely'
	},
	{
		id: 'tip',
		icon: ScanQrIcon as IconComponent,
		message: 'Scan a QR code from a trusted issuer to add credentials'
	},
	{
		id: 'reminder',
		icon: CreditCardCheckIcon as IconComponent,
		message: 'Nothing is shared without your approval'
	}
];

const WalletIntroMessage = () => {
	const [messages] = useState(() => walletMessages[Math.floor(Math.random() * walletMessages.length)]);

	return (
		<div className="flex flex-col items-center justify-center gap-4 text-center grow">
			<messages.icon size={76} strokeWidth={1} className="text-lm-gray-500 dark:text-white shrink-0" aria-hidden="true" />
			<p className="font-medium text-lm-gray-500 dark:text-white">
				{messages.message}
			</p>
		</div>
	);
};

export default WalletIntroMessage;
