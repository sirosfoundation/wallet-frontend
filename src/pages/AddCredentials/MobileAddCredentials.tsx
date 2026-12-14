import { Camera } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { H1 } from '@/components/Shared/Heading';
import OptionCard from '@/components/Shared/OptionCard';
import CredentialOfferCard from '@/components/AddCredentials/CredentialOfferCard';
import { ScanQrIcon } from '@/components/Shared/CustomIcons';
import { IdCard, HeartPulse, GraduationCap } from 'lucide-react'

interface MobileAddCredentialsProps {
	isScanAvailable: boolean;
	onScanQr: () => void;
	onScanPhotoId: () => void;
}

const MobileAddCredentials = ({ isScanAvailable, onScanQr = () => {}, onScanPhotoId = () => {} }: MobileAddCredentialsProps) => {
	const { t } = useTranslation();
	return (
		<div className="px-6 sm:px-12 w-full">
			<H1 heading={t('Add Credentials')} />
			<div className="my-4 flex flex-col gap-3">
				<OptionCard
					id="native-add-scan-qr"
					icon={ScanQrIcon}
					title="Scan QR Code"
					description="Scan a QR code to add a credential to your wallet."
					onClick={onScanQr}
				/>
				<OptionCard
					id="native-add-scan-photo-id"
					icon={Camera}
					title="Scan Photo ID"
					description="Use your passport to create a digital Photo ID."
					onClick={onScanPhotoId}
				/>
				<section className="flex flex-col gap-4 py-3 grow w-full max-w-md mx-auto">
					<h2 className="text-lg font-medium text-lm-gray-900 dark:text-white">
						Credential offers
					</h2>
					<CredentialOfferCard
						icon={IdCard}
						name="Personal Identification Data (PID)"
						format="ARF 1.5 SD-JWT VC"
						issuer="default.issuer.id.siros.org"
						onClick={() => {}}
					/>
					<CredentialOfferCard
						icon={HeartPulse}
						name="European Health Insurance Card"
						format="SD-JWT VC"
						issuer="default.issuer.id.siros.org"
						onClick={() => {}}
					/>
					<CredentialOfferCard
						icon={GraduationCap}
						name="University Diploma"
						format="Portable ELM"
						issuer="default.issuer.id.siros.org"
						onClick={() => {}}
					/>
				</section>
			</div>
		</div>
	);
};

export default MobileAddCredentials;
