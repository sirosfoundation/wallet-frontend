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
import type { ReviewChoice, ReviewSlot } from '@sirosfoundation/siros-wallet-core';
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
import { CredentialSlot } from './CredentialSlot';
import { embedded, Hint, plain, readable, text, useReviewDetails } from './ReviewDetails';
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

// Positions only have meaning within this exact request. Never carry approvals across requests.
export const PresentationOverviewScreen: FC<PresentationOverviewScreenProps> = (props) => {
	const [current, setCurrent] = useState({ request: props.request, key: 0 });
	if (current.request !== props.request) {
		setCurrent({ request: props.request, key: current.key + 1 });
		return null;
	}
	return <PresentationConsent key={current.key} {...props} />;
};

const PresentationConsent: FC<PresentationOverviewScreenProps> = ({
	request,
	strongAuthentication,
	onAccept,
	onDecline,
}) => {
	const { t } = useTranslation();
	const { verifier, plans, ui_labels: labels } = request;
	const { fields, visible, display } = useReviewDetails();
	const planName = useId();
	const [closed, setClosed] = useState(false);
	const [confirmed, setConfirmed] = useState(false);

	// Preserve the engine's ordering, including empty optional slots. Suggestions still need consent.
	function begin(plan: number): ReviewChoice {
		return { plan, slots: plans[plan].slots.map(slot => [...slot.selected]) };
	}
	const [choice, setChoice] = useState<ReviewChoice | null>(() => plans.length === 1 ? begin(0) : null);
	if (closed) return null;
	const slots = choice && plans[choice.plan].slots;
	const transactions = slots?.flatMap((slot, i) => slot.transaction && choice.slots[i].length ? [slot.transaction] : []) ?? [];
	const confirming = !confirmed && transactions.length === 1;
	const actions = confirming ? transactions[0].ui_labels : labels;
	const shown = (slot: ReviewSlot) => !confirming || !!slot.transaction;

	// C3 binds one authorization to one transaction. Never combine multiple authorizations.
	const complete = slots && readable(verifier.id) && visible(verifier.items)
		&& [actions.transaction_title, actions.affirmative_action_label, actions.denial_action_label].every(readable)
		&& transactions.length <= 1 && transactions.every(({ items, payment }) => visible(items)
			&& (payment ? visible([payment.counterparty, payment.amount], true) : items?.length > 0))
		&& slots.every((slot, i) => !shown(slot) || choice.slots[i].every(index => {
			const option = slot.options[index];
			return readable(option?.card.title) && !!option.items?.length && visible(option.items, option.format === 'zkp_req');
		}));
	// The default passkey prompt provides presence only. TS12 requires strong authentication.
	const missingAuthentication = !strongAuthentication && transactions.some(item => item.payment);
	const ready = complete && !missingAuthentication && choice.slots.some(picks => picks.length > 0)
		&& slots.every((slot, i) => !shown(slot) || !slot.required || choice.slots[i].length > 0);

	function choose(index: number, picks: number[]) {
		if (slots[index].transaction) setConfirmed(false);
		setChoice({ plan: choice.plan, slots: choice.slots.map((previous, i) => i === index ? picks : previous) });
	}

	function accept() {
		if (!ready) return;
		if (confirming) {
			setConfirmed(true);
			return;
		}
		setClosed(true);
		onAccept(choice);
	}

	const buttons = (
		<>
			<Button variant="primary" size="lg" disabled={!ready} onClick={accept}>
				{readable(actions.affirmative_action_label) ? text(actions.affirmative_action_label) : t('presentCredentialsFlow.overview.share')}
			</Button>
			<Button variant="outline" size="lg" onClick={() => { setClosed(true); onDecline(); }}>
				{readable(actions.denial_action_label) ? text(actions.denial_action_label) : t('presentCredentialsFlow.overview.decline')}
			</Button>
		</>
	);

	return (
		<FlowScreen key={confirming ? 'transaction' : 'disclosure'} buttons={buttons}>
			<div className="mt-4">
				<H1 heading={readable(actions.transaction_title) ? text(actions.transaction_title) : t('presentCredentialsFlow.overview.title')} />
			</div>
			<dl className="wrap-break-word">
				<dt className="font-bold not-first:mt-4">{t('presentCredentialsFlow.overview.requester')}</dt>
				{embedded(verifier.icon) && <dd><img className="max-h-8 max-w-8" src={embedded(verifier.icon)} alt="" /></dd>}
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
				{t('presentCredentialsFlow.overview.paymentAuthentication')}
			</p>}
			{labels.security_hint && <Hint value={labels.security_hint} />}
			{plans.length > 1 && (
				<fieldset className="mt-4">
					<legend className="font-bold">{t('presentCredentialsFlow.overview.plan')}</legend>
					{plans.map((plan, i) => (
						<label key={i} className="mt-2 flex items-center gap-2">
							<input type="radio" name={planName} checked={choice?.plan === i}
								onChange={() => { setConfirmed(false); setChoice(begin(i)); }} />
							<span>{plan.slots.map(({ transaction, options }, j) => (
								<span key={j} className="block">
									{transaction && <strong>{text(transaction.ui_labels.transaction_title)} · </strong>}
									<bdi>{[...new Set(options.map(o => plain(o.card.title)))].join(' / ')}</bdi>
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
					{confirmed && payment
						? <Button variant="link" onClick={() => setConfirmed(false)}>{t('presentCredentialsFlow.overview.reviewPayment')}</Button>
						: fields(items)}
				</section>
			))}
			{slots && <div className="mt-4">
				<h2 className="font-bold">
					{t('presentCredentialsFlow.overview.requestedInformation')}
				</h2>
				<ul>
					{slots.map((slot, i) => shown(slot) && (
						<li key={`${choice.plan}-${i}`} className="mt-2">
							<CredentialSlot slot={slot} picks={choice.slots[i]} choose={picks => choose(i, picks)} fields={fields} />
						</li>
					))}
				</ul>
			</div>}
			{slots && !complete && <p role="status" className="mt-4 text-sm text-lm-red dark:text-dm-red-light">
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
