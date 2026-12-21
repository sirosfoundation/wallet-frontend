import { FC, ReactNode, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatDate } from 'wallet-common';

const MAX_STRING_LENGTH = 100;

const isObject = (val: unknown): val is Record<string, unknown> =>
	!!val && typeof val === 'object' && !Array.isArray(val);

const indentOf = (depth: number): string => (depth === 0 ? '' : 'pl-4');

const NameLabel: FC<Readonly<{ name?: string }>> = ({ name }) => (
	<span className="text-lm-gray-800 dark:text-dm-gray-200">
		{name && `"${name}"`}:
	</span>
);

/**
 * Arrays and objects share one collapsible shell; both pass their children as
 * [key, value] entries, so the key is the property name or the array position
 * rather than the loop index.
 */
const BranchNode: FC<
	Readonly<{
		name?: string;
		depth: number;
		summary: string;
		entries: ReadonlyArray<readonly [string, unknown]>;
	}>
> = ({ name, depth, summary, entries }) => {
	const [expanded, setExpanded] = useState(depth === 0);

	return (
		<div className={indentOf(depth)}>
			<button
				type="button"
				className="cursor-pointer text-left text-lm-gray-900 dark:text-dm-gray-100"
				onClick={() => setExpanded((prev) => !prev)}
				aria-expanded={expanded}
			>
				{expanded ? '▼' : '▶'} {name && `"${name}"`}: {summary}
			</button>
			{expanded &&
				entries.map(([key, item]) => (
					<JsonViewer key={key} name={key} value={item} depth={depth + 1} />
				))}
		</div>
	);
};

const StringNode: FC<Readonly<{ name?: string; depth: number; value: string }>> = ({
	name,
	depth,
	value,
}) => {
	const { t } = useTranslation();
	const [showFullString, setShowFullString] = useState(false);

	const shouldTruncate = value.length > MAX_STRING_LENGTH;
	const displayValue =
		showFullString || !shouldTruncate
			? `"${value}"`
			: `"${value.slice(0, MAX_STRING_LENGTH)}..."`;

	return (
		<div className={`${indentOf(depth)} break-all`}>
			<NameLabel name={name} />{' '}
			<span className="text-lm-green dark:text-dm-green">{displayValue}</span>
			{shouldTruncate && (
				<button
					onClick={() => setShowFullString((prev) => !prev)}
					className="ml-2 text-xs text-lm-gray-900 dark:text-dm-gray-100 underline"
				>
					{showFullString ? t('common.showLess') : t('common.showMore')}
				</button>
			)}
		</div>
	);
};

const primitiveClassName = (value: unknown): string => {
	if (typeof value === 'number') return 'text-lm-yellow dark:text-dm-yellow';
	if (typeof value === 'boolean') return 'text-lm-pink dark:text-dm-pink';
	if (value === null) return '';
	return 'text-lm-green dark:text-dm-green';
};

const primitiveDisplay = (value: unknown): ReactNode => {
	if (typeof value === 'number') return value;
	if (typeof value === 'boolean') return value ? 'true' : 'false';
	return null;
};

const PrimitiveNode: FC<Readonly<{ name?: string; depth: number; value: unknown }>> = ({
	name,
	depth,
	value,
}) => (
	<div className={indentOf(depth)}>
		<NameLabel name={name} />{' '}
		<span className={primitiveClassName(value)}>{primitiveDisplay(value)}</span>
	</div>
);

export const JsonViewer: FC<
	Readonly<{
		name?: string;
		value: unknown;
		depth?: number;
	}>
> = ({ name, value, depth = 0 }) => {
	// Keeps every node reactive to language changes, since dates are localized.
	useTranslation();

	if (Array.isArray(value)) {
		return (
			<BranchNode
				name={name}
				depth={depth}
				summary={`[Array(${value.length})]`}
				entries={value.map((item, index) => [String(index), item] as const)}
			/>
		);
	}

	if (value instanceof Date) {
		return (
			<div className={indentOf(depth)}>
				<NameLabel name={name} />{' '}
				<span className="text-lm-green dark:text-dm-green">
					{formatDate(value, 'date')}
				</span>
			</div>
		);
	}

	if (isObject(value)) {
		const keys = Object.keys(value);
		return (
			<BranchNode
				name={name}
				depth={depth}
				summary={`{Object(${keys.length})}`}
				entries={keys.map((key) => [key, value[key]] as const)}
			/>
		);
	}

	if (typeof value === 'string') {
		return <StringNode name={name} depth={depth} value={value} />;
	}

	return <PrimitiveNode name={name} depth={depth} value={value} />;
};

export default JsonViewer;
