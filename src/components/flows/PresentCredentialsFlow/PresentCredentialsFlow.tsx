import {
	Fragment,
	useContext,
	useEffect,
	useId,
	useRef,
	useState,
	type FC,
	type PropsWithChildren,
	type ReactElement,
} from 'react';
import { Navigate } from 'react-router';
import { CircleCheckIcon, CircleXIcon } from 'lucide-react';
import { beginReview, imageSource, reviewText } from '@sirosfoundation/siros-wallet-core/review.js';
import type {
	PresentationErrorState,
	PresentationResult,
	PresentCredentialsFlowView,
} from './types';
import Spinner from '@/components/Shared/Spinner';
import { useTenant } from '@/context/TenantContext';
import Button from '@/components/Buttons/Button';
import { H1 } from '@/components/Shared/Heading';
import Header from '@/components/Layout/Header';
import { useTranslation } from 'react-i18next';
import { SwitchCredentialPopup } from '@/components/Popups/SwitchCredentialPopup';
import { CredentialSlot } from './CredentialSlot';
import { Hint, text, useReviewDetails } from './ReviewDetails';
import SessionContext from '@/context/SessionContext';

type PresentCredentialsFlowProps = {
	view: PresentCredentialsFlowView;
};

/**
 * Present Credentials Flow.
 *
 * Renders the flow for presenting credentials to a verifier.
 */
export const PresentCredentialsFlow: FC<PresentCredentialsFlowProps> = ({
	view,
}) => {
	return (
		<FlowContainer>
			<PresentCredentialsFlowRouter view={view} />
		</FlowContainer>
	);
};

type PresentCredentialsFlowRouterProps = {
	view: PresentCredentialsFlowView;
};

/**
 * Router for the Present Credentials Flow.
 */
const PresentCredentialsFlowRouter: FC<PresentCredentialsFlowRouterProps> = ({
	view,
}) => {
	switch (view.status) {
		case 'loading':
			return <PresentationLoadingScreen />;
		case 'request':
			return <PresentationOverviewScreen {...view} />;
		case 'held-error':
			return <PresentationHeldErrorScreen {...view} />;
		case 'sharing':
			return <PresentationSharingScreen {...view} />;
		case 'shared':
			return <PresentationCompleteScreen {...view} />;
		case 'error':
			return <PresentationErrorScreen {...view} />;
		default:
			// If no handler found, we assume the user isn't meant to be here,
			// and redirect to home.
			return <RedirectHome />;
	}
};

const RedirectHome: FC = () => {
	const { buildPath } = useTenant();
	return <Navigate to={buildPath()} />;
};

/**
 * Loading screen for the Present Credentials Flow.
 */
const PresentationLoadingScreen: FC = () => (
	<FlowScreen>
		<div className="flex flex-col gap-4 justify-center items-center h-[80vh]">
			<Spinner size="large" standalone />
		</div>
	</FlowScreen>
);

type PresentationOverviewScreenProps = Omit<Extract<PresentCredentialsFlowView, { status: 'request' }>, 'status'>;

// Only choices made on this exact screen can be returned to the wallet.
export const PresentationOverviewScreen: FC<PresentationOverviewScreenProps> = (props) => {
	const [current, setCurrent] = useState({ request: props.request, key: 0 });
	if (current.request !== props.request) {
		setCurrent({ request: props.request, key: current.key + 1 });
		return null;
	}
	return <PresentationConsent key={`${current.key}-${props.strongAuthentication}`} {...props} />;
};

const PresentationConsent: FC<PresentationOverviewScreenProps> = ({
	request,
	dcApi,
	strongAuthentication,
	onAccept,
	onDecline,
}) => {
	const { t } = useTranslation();
	const { verifier, plans, ui_labels: labels } = request;
	const planName = useId();
	const [switching, setSwitching] = useState<number>();
	const [review, setReview] = useState(() => beginReview(request, strongAuthentication));
	const { fields, display } = useReviewDetails((image, loaded) => setReview(state => state?.image(image, loaded)));

	if (!review) return null;
	const { ready, actions, choice, transactions, confirming, slots, complete, missingAuthentication } = review;
	const active = slots.find(({ index }) => index === switching);

	// A transaction screen hides non-transaction slots. Only combine the two
	// actions when this screen also shows the entire disclosure.
	const combined = dcApi && confirming && review.plan !== undefined && slots.length === plans[review.plan].slots.length;

	function accept() {
		const next = choice ? review : review.confirm();
		if ((!choice && !combined) || !next.choice) return setReview(next);
		setReview(null);
		onAccept(next.choice);
	}

	const buttons = (
		<>
			<Button variant="primary" size="lg" disabled={!ready} onClick={accept}>
				{text(actions.affirmative_action_label || t('presentCredentialsFlow.overview.share'))}
				{combined && <> · {text(labels.affirmative_action_label || t('presentCredentialsFlow.overview.share'))}</>}
			</Button>
			<Button variant="outline" size="lg" onClick={() => { setReview(null); onDecline(); }}>
				{text(actions.denial_action_label || t('presentCredentialsFlow.overview.decline'))}
			</Button>
		</>
	);

	return (
		<FlowScreen key={confirming ? 'transaction' : 'disclosure'} buttons={buttons}>
			<div className="mt-4">
				<H1 heading={text(actions.transaction_title || t('presentCredentialsFlow.overview.title'))} />
			</div>
			<dl className="wrap-break-word">
				<dt className="font-bold not-first:mt-4">{t('presentCredentialsFlow.overview.requester')}</dt>
				{imageSource(verifier.icon) && <dd><img className="max-h-8 max-w-8" src={imageSource(verifier.icon)} alt="" /></dd>}
				{verifier.name && <dd className="mt-2">{text(verifier.name)}</dd>}
				<dd className="mt-2">
					{verifier.domain && verifier.domain !== verifier.id
						? <details><summary><bdi>{verifier.domain}</bdi></summary><bdi>{verifier.id}</bdi></details>
						: <bdi>{verifier.id}</bdi>}
				</dd>
				{verifier.client_name && <dd className="mt-2">{t('presentCredentialsFlow.overview.client')} · {text(verifier.client_name)}</dd>}
			</dl>
			{fields(verifier.items, true)}
			{missingAuthentication && <p role="status" className="mt-4 text-sm text-lm-red dark:text-dm-red-light">
				{t('presentCredentialsFlow.overview.transactionAuthentication')}
			</p>}
			{labels.security_hint && <Hint value={labels.security_hint} />}
			{plans.length > 1 && (
				<fieldset className="mt-4">
					<legend className="font-bold">{t('presentCredentialsFlow.overview.plan')}</legend>
					{plans.map((plan, i) => (
						<label key={i} className="mt-2 flex items-center gap-2">
							<input type="radio" name={planName} checked={review.plan === i}
								onChange={() => setReview(review.selectPlan(i))} />
							<span>{plan.slots.map(({ transaction, options }, j) => (
								<span key={j} className="block">
									{transaction && <strong>{text(transaction.ui_labels.transaction_title)} · </strong>}
									<bdi>{[...new Set(options.map(o => reviewText(o.card.title)))].join(' / ')}</bdi>
								</span>
							))}</span>
						</label>
					))}
				</fieldset>
			)}
			{transactions.map(({ ui_labels, payment, items }, i) => (
				<section key={i} className="mt-4 space-y-2 border border-lm-gray-700 dark:border-dm-gray-400 rounded-md p-4 whitespace-pre-wrap wrap-break-word">
					{!confirming && <h2 className="font-bold">{text(ui_labels.transaction_title)}</h2>}
					{payment && <dl className={confirming ? 'space-y-2' : 'grid grid-cols-2 gap-2 text-sm'}>
						{[payment.counterparty, payment.amount].map((item, index) => item && (
							<Fragment key={index}>
								<dt>{text(item.label)}</dt>
								<dd className={confirming ? 'text-2xl font-bold' : 'font-bold'}>{display(item.value, item.label)}</dd>
							</Fragment>
						))}
					</dl>}
					{ui_labels.security_hint && <Hint value={ui_labels.security_hint} />}
					{!confirming && payment
						? <Button variant="link" onClick={() => setReview(review.back())}>{t('presentCredentialsFlow.overview.reviewPayment')}</Button>
						: fields(items)}
				</section>
			))}
			{!!slots.length && <div className="mt-4">
				<h2 className="font-bold">
					{t('presentCredentialsFlow.overview.requestedInformation')}
				</h2>
				<ul>
					{slots.map(({ slot, index, picks }) => (
						<li key={`${review.plan}-${index}`} className="mt-2">
							<div className="border border-lm-gray-700 dark:border-dm-gray-400 rounded-md p-4 flex flex-col gap-4">
								<CredentialSlot slot={slot} picks={picks} choose={i => setReview(review.select(index, i))} fields={fields} />
								{!slot.multiple && picks.length === 1 && slot.options.length > 1 && (
									<div className="px-4 pt-4 pb-1 -mx-4 border-t border-t-lm-gray-600 dark:border-t-dm-gray-400">
										<Button
											variant="link"
											linkClassName="flex items-center gap-1"
											ariaLabel={t('presentCredentialsFlow.overview.switchCredentialAria', {
												name: reviewText(slot.options[picks[0]].card.title),
												count: slot.options.length,
											})}
											onClick={() => setSwitching(index)}
										>
											{t('presentCredentialsFlow.overview.switchCredential')}
											<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" strokeWidth={2} className="w-6 h-6" aria-hidden="true" >
												<rect x="4" y="4" width="19" height="14" rx="2" fill="transparent" className="stroke-lm-gray-700 dark:stroke-dm-gray-300" />
												<rect x="2" y="7" width="19" height="14" rx="2" className="fill-lm-gray-700 dark:fill-dm-gray-300" />
												<text x="11" y="18" textAnchor="middle" fontSize="12" fontWeight="600" className="fill-white dark:fill-black">
													{slot.options.length - 1}
												</text>
											</svg>
										</Button>
									</div>
								)}
							</div>
						</li>
					))}
				</ul>
			</div>}
			{active && <SwitchCredentialPopup
				options={active.slot.options}
				selected={active.picks[0]}
				onClose={() => setSwitching(undefined)}
				selectCredential={i => setReview(review.select(active.index, i))}
			/>}
			{!!slots.length && !complete && <p role="status" className="mt-4 text-sm text-lm-red dark:text-dm-red-light">
				{transactions.length > 1 ? t('presentCredentialsFlow.overview.multipleTransactions') : t('presentCredentialsFlow.overview.incomplete')}
			</p>}
		</FlowScreen>
	);
};

const PresentationHeldErrorScreen: FC<Extract<PresentCredentialsFlowView, { status: 'held-error' }>> = ({
	recipient, error, title, description, onClose,
}) => {
	const { t } = useTranslation();
	return (
		<FlowScreen buttons={<>
			<Button variant="primary" size="lg" onClick={() => onClose('return')}>{t('presentCredentialsFlow.error.sendError')}</Button>
			<Button variant="outline" size="lg" onClick={() => onClose('dismiss')}>{t('common.cancel')}</Button>
		</>}>
			<H1 heading={title || t('openIdCallback.vpFlowError.title')} />
			{description && <p role="alert" className="my-4">{description}</p>}
			<p>{t('presentCredentialsFlow.error.releaseError')}</p>
			<div className="mt-4 rounded-md bg-lm-gray-200 p-4 wrap-break-word dark:bg-dm-gray-800">
				<bdi className="block font-semibold">{recipient}</bdi>
				<bdi className="mt-1 block text-sm">{error}</bdi>
			</div>
		</FlowScreen>
	);
};

type PresentationSharingScreenProps = {
	onCancel?: () => void;
	messages?: string[];
};

/**
 * Screen that shows the sharing progress of the presentation request.
 */
const PresentationSharingScreen: FC<PresentationSharingScreenProps> = ({
	onCancel,
	messages,
}) => {
	const { t } = useTranslation();
	const items = messages?.length ? messages : [t('common.loading')];
	const [index, setIndex] = useState(0);

	useEffect(() => {
		if (items.length <= 1) return;
		const id = setInterval(
			() => setIndex((i) => (i + 1) % items.length),
			1000 * 8,
		);
		return () => clearInterval(id);
	}, [items.length]);

	return (
		<FlowScreen
			buttons={
				typeof onCancel === 'function' && (
					<Button variant="outline" size="lg" onClick={onCancel}>
						{t('common.cancel')}
					</Button>
				)
			}
		>
			<div className="flex flex-col gap-4 justify-center items-center h-100">
				<Spinner size="large" standalone />
				<p
					className="text-center text-2xl font-bold animate-text-shimmer"
					role="status"
					aria-live="polite"
				>
					{items[index]}
				</p>
			</div>
		</FlowScreen>
	);
};

type PresentationCompleteScreenProps = {
	result: PresentationResult;
	onClose?: () => void;
};

/**
 * Screen that shows the completion of the presentation request.
 */
const PresentationCompleteScreen: FC<PresentationCompleteScreenProps> = ({
	result,
	onClose,
}) => {
	const { t } = useTranslation();
	const closable = typeof onClose === 'function';
	const buttons = closable ? (
		<Button variant="primary" size="lg" onClick={() => onClose()}>
			{result.redirectUri ? t('common.continue') : t('common.close')}
		</Button>
	) : undefined;

	return (
		<FlowScreen buttons={buttons}>
			<CircleCheckIcon
				size={80}
				strokeWidth={1}
				className="mt-10 text-lm-green dark:text-dm-green"
				aria-hidden="true"
			/>
			<div className="pt-6 space-y-4" role="status">
				<h1 className="text-2xl font-bold">{t('presentCredentialsFlow.completed.title')}</h1>
				<p>{t('presentCredentialsFlow.completed.description', { verifierName: result.verifierName })}</p>
				{result.warning && <p role="alert">{result.warning}</p>}
				<hr className="border-lm-gray-300 dark:border-dm-gray-700" />
				{!closable && <p>{t('presentCredentialsFlow.completed.redirecting')}</p>}
			</div>
		</FlowScreen>
	);
};

type PresentationErrorScreenProps = {
	state: PresentationErrorState
};

/**
 * Screen that shows the error state of the presentation request.
 */
const PresentationErrorScreen: FC<PresentationErrorScreenProps> = ({
	state,
}) => {
	const { t } = useTranslation();
	return (
		<FlowScreen
			buttons={
				<Button variant="primary" size="lg" onClick={state.onClose}>
					{state.redirectUri ? t('common.continue') : t('presentCredentialsFlow.error.close')}
				</Button>
			}
		>
			<CircleXIcon
				size={80}
				strokeWidth={1}
				className="mt-10 text-lm-red dark:text-dm-red"
				aria-hidden="true"
			/>
			<div className="pt-6 space-y-4" role="alert">
				<h1 className="text-2xl font-bold">{state.title}</h1>
				<p>{state.description}</p>
			</div>
		</FlowScreen>
	);
};

// UI components for the flow screens.

const FlowContainer: FC<PropsWithChildren> = ({ children }) => {
	const { api } = useContext(SessionContext);
	const session = api?.getSession();
	return (
		<div className="relative max-w-[500px] m-auto flex flex-col gap-4 min-h-screen">
			<Header sticky={false} alwaysVisible username={session?.displayName || session?.username} />
			{children}
		</div>
	);
};

const FlowScreen: FC<PropsWithChildren<{ buttons?: ReactElement }>> = ({
	children,
	buttons,
}) => {
	const ref = useRef<HTMLDivElement>(null);

	useEffect(() => {
		ref.current?.focus();
	}, []);

	return (
		<>
			<div
				ref={ref}
				tabIndex={-1}
				className="max-w-[500px] mx-6 mb-[max(25vh,13.5rem)] focus:outline-none"
			>
				{children}
			</div>
			{buttons && (
				<div
					className="
					fixed bottom-0 w-[min(500px,100%)] px-6 pt-4 pb-10 bg-lm-gray-100 dark:bg-dm-gray-900 flex flex-col gap-4
					before:content-[''] before:pointer-events-none before:absolute before:bottom-full before:left-0 before:right-0 before:h-12
					before:bg-linear-to-t before:from-lm-gray-100 dark:before:from-dm-gray-900 before:to-transparent"
				>
					{buttons}
				</div>
			)}
		</>
	);
};
