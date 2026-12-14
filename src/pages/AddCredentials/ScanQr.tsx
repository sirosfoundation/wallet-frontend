import BackButton from '@/components/Layout/Navigation/BackButton';

const ScanQr = () => {
	return (
		<div className="px-6 w-full max-w-md mx-auto">
			<div className="flex flex-col gap-4 p-8 rounded-xl bg-primary text-white">
				<div className="relative w-full aspect-square overflow-hidden rounded-lg bg-lm-gray-400">
				</div>
				<hr className="border-lm-gray-300" />
				<p className="text-sm font-medium text-center text-white">
					Scan the device's QR code with your phone.
				</p>
			</div>
			<BackButton />
		</div>
	);
};

export default ScanQr;
