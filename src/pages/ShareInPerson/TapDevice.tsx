import { Nfc } from 'lucide-react';
import BackButton from '@/components/Layout/Navigation/BackButton';

const TapDevice = () => {
	return (
		<div className="px-6 w-full max-w-md mx-auto">
			<div className="flex flex-col gap-4 p-8 rounded-xl bg-primary text-white">
				<div className="flex justify-center py-2">
					<Nfc size={48} strokeWidth={1.5} aria-hidden="true" />
				</div>
				<hr className="border-lm-gray-300" />
				<p className="text-sm font-medium text-center">
					Tap your phone against the device.
				</p>
			</div>
			<BackButton />
		</div>
	);
};

export default TapDevice;
