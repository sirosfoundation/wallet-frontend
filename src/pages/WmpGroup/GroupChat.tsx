import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams } from 'react-router';
import { H1 } from '@/components/Shared/Heading';
import Button from '@/components/Buttons/Button';
import { useTenant } from '@/context/TenantContext';
import { useWmpGroups } from '@/context/WmpGroupContext';
import { logger } from '@/logger';
import { findFlowLink } from '@/lib/wmp-group/flowLinks';
import type { GroupMessage } from '@/lib/wmp-group/WmpGroupSession';

const shortId = (id: string) => (id.length > 14 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id);

/** A member's label: the latest name it sent, else its short id. */
function memberLabel(messages: GroupMessage[], id: string): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		if (!messages[i].own && messages[i].from === id && messages[i].name) return messages[i].name as string;
	}
	return shortId(id);
}

/** A joined group: its messages, a reply box (to the group or privately to one member), and Leave. */
const GroupChat = () => {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const { buildPath } = useTenant();
	const { groupId = '' } = useParams();
	const { groups, send, leave } = useWmpGroups();
	const group = groups.find((g) => g.id === groupId);
	const [text, setText] = useState('');
	const [sending, setSending] = useState(false);
	const [error, setError] = useState<string | null>(null);
	/** The member a private reply goes to (its id), or null for the whole group. */
	const [privateTo, setPrivateTo] = useState<string | null>(null);
	const bottom = useRef<HTMLDivElement>(null);
	const input = useRef<HTMLInputElement>(null);

	useEffect(() => {
		bottom.current?.scrollIntoView?.({ block: 'end' });
	}, [group?.messages.length]);

	if (!group) {
		return (
			<div className="px-6 sm:px-12 w-full">
				<H1 heading={t('wmpGroup.chatTitle')} />
				<p className="mt-4 text-lm-gray-800 dark:text-dm-gray-200">{t('wmpGroup.notJoined')}</p>
				<div className="mt-4">
					<Button variant="secondary" onClick={() => navigate(buildPath('groups'))}>{t('wmpGroup.allGroups')}</Button>
				</div>
			</div>
		);
	}

	const onSend = async (event: React.FormEvent) => {
		event.preventDefault();
		if (!text.trim()) return;
		setSending(true);
		setError(null);
		try {
			// The private reply stays on until it is cancelled: a follow-up
			// never goes to the whole group by surprise.
			await send(group.id, text, privateTo ?? undefined);
			setText('');
		} catch (e) {
			logger.warn('wmp group: send failed', (e as Error)?.message);
			setError(t('wmpGroup.sendFailed'));
		} finally {
			setSending(false);
		}
	};

	const onLeave = async () => {
		await leave(group.id);
		navigate(buildPath('groups'), { replace: true });
	};

	const replyPrivately = (memberId: string) => {
		setPrivateTo(memberId);
		input.current?.focus();
	};

	return (
		<div className="px-6 sm:px-12 w-full">
			<H1 heading={group.label || t('wmpGroup.unnamedGroup')}>
				<Button variant="delete" onClick={onLeave}>{t('wmpGroup.leave')}</Button>
			</H1>
			<p className="text-sm text-lm-gray-800 dark:text-dm-gray-200 break-all">
				{t('wmpGroup.via', { relay: new URL(group.relayOrigin).host })}
			</p>

			<div className="mt-4 space-y-2" aria-live="polite">
				{group.messages.length === 0 && (
					<p className="text-lm-gray-800 dark:text-dm-gray-200">{t('wmpGroup.noMessages')}</p>
				)}
				{group.messages.map((m) => (
					<div key={m.id} className={`flex ${m.own ? 'justify-end' : 'justify-start'}`}>
						<div className={`max-w-[80%] px-3 py-2 rounded-lg text-sm break-words ${m.private ? 'border-2 border-dashed border-primary dark:border-primary-light ' : ''}${m.own
							? 'bg-primary text-white'
							: 'bg-lm-gray-200 dark:bg-dm-gray-800 text-lm-gray-900 dark:text-dm-gray-100'}`}>
							{!m.own && (
								<p className="text-xs opacity-75 mb-1" title={t('wmpGroup.nameUnverified', { id: m.from })}>
									{m.name ?? shortId(m.from)}
								</p>
							)}
							{m.private && (
								<p className="text-xs font-semibold mb-1">
									{m.own && m.to
										? t('wmpGroup.privateTo', { name: memberLabel(group.messages, m.to) })
										: t('wmpGroup.privateFrom')}
								</p>
							)}
							{/* Text only: messages from the group are untrusted and are never rendered as HTML. */}
							<p className="whitespace-pre-wrap">{m.text}</p>
							{!m.own && (() => {
								// A credential offer or presentation request in the message: opened in
								// the wallet's usual flow (trust check and consent), as a scanned QR.
								const link = findFlowLink(m.text);
								if (!link) return null;
								return (
									<div className="mt-2 pt-2 border-t border-lm-gray-400 dark:border-dm-gray-600">
										<p className="font-semibold">
											{t(link.kind === 'presentation_request' ? 'wmpGroup.flowPresentationTitle' : 'wmpGroup.flowOfferTitle')}
										</p>
										{link.requesterHost && <p className="text-xs break-all">{t('wmpGroup.flowFrom', { host: link.requesterHost })}</p>}
										<p className="text-xs mt-1">{t('wmpGroup.flowNotice')}</p>
										<div className="mt-2">
											<Button variant="primary" onClick={() => navigate(`${buildPath('cb')}${link.search}`)}>
												{t('wmpGroup.flowOpen')}
											</Button>
										</div>
									</div>
								);
							})()}
							{!m.own && privateTo !== m.from && (
								<button
									type="button"
									className="mt-1 text-xs underline opacity-75 hover:opacity-100"
									onClick={() => replyPrivately(m.from)}
								>
									{t('wmpGroup.replyPrivately')}
								</button>
							)}
						</div>
					</div>
				))}
				<div ref={bottom} />
			</div>

			{privateTo && (
				<div className="mt-4 flex items-center justify-between gap-2 px-3 py-2 rounded-lg border-2 border-dashed border-primary dark:border-primary-light text-sm text-lm-gray-900 dark:text-dm-gray-100">
					<span>{t('wmpGroup.privateTo', { name: memberLabel(group.messages, privateTo) })}</span>
					<button type="button" className="text-xs underline" onClick={() => setPrivateTo(null)}>
						{t('wmpGroup.backToGroup')}
					</button>
				</div>
			)}
			<form onSubmit={onSend} className={`${privateTo ? 'mt-2' : 'mt-4'} flex gap-2`}>
				<input
					ref={input}
					type="text"
					className="w-full px-3 py-2 bg-lm-gray-200 dark:bg-dm-gray-800 border border-lm-gray-600 dark:border-dm-gray-400 dark:text-white rounded-lg dark:inputDarkModeOverride"
					aria-label={privateTo ? t('wmpGroup.privateTo', { name: memberLabel(group.messages, privateTo) }) : t('wmpGroup.messageAriaLabel')}
					placeholder={privateTo ? t('wmpGroup.privatePlaceholder') : t('wmpGroup.messagePlaceholder')}
					value={text}
					disabled={sending}
					maxLength={2000}
					onChange={(event) => setText(event.target.value)}
				/>
				<Button type="submit" variant="primary" disabled={sending || !text.trim()}>{t('wmpGroup.send')}</Button>
			</form>
			{error && <p className="mt-2 text-lm-red dark:text-dm-red">{error}</p>}
		</div>
	);
};

export default GroupChat;