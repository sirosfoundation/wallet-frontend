import { FC, ReactNode, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatDate } from 'wallet-common';

const MAX_STRING_LENGTH = 100;

const isObject = (val: unknown): val is Record<string, unknown> =>
	!!val && typeof val === 'object' && !Array.isArray(val);

export const JsonViewer: FC<{
	name?: string;
	value: unknown;
	depth?: number;
}> = ({ name, value, depth = 0 }) => {
	const { t } = useTranslation();
	const [expanded, setExpanded] = useState(depth === 0);
	const [showFullString, setShowFullString] = useState(false);

	const toggleExpanded = () => setExpanded((prev) => !prev);
	const toggleString = () => setShowFullString((prev) => !prev);

	const indentClass = depth === 0 ? '' : 'pl-4';

	if (Array.isArray(value)) {
		return (
			<div className={`${indentClass}`}>
				<button
					type="button"
					className="cursor-pointer text-left text-lm-gray-900 dark:text-dm-gray-100"
					onClick={toggleExpanded}
					aria-expanded={expanded}
				>
					{expanded ? '▼' : '▶'} {name && `"${name}"`}: [Array({value.length})]
				</button>
				{expanded &&
					value.map((item, idx) => (
						<JsonViewer
							key={idx}
							name={String(idx)}
							value={item}
							depth={depth + 1}
						/>
					))}
			</div>
		);
	}

	if (value instanceof Date) {
		return (
			<div className={`${indentClass}`}>
				<span className="text-lm-gray-800 dark:text-dm-gray-200">
					{name && `"${name}"`}:
				</span>{' '}
				<span className="text-lm-green dark:text-dm-green">
					{formatDate(value, 'date')}
				</span>
			</div>
		);
	}

	if (isObject(value)) {
		const keys = Object.keys(value);
		return (
			<div className={`${indentClass}`}>
				<button
					type="button"
					className="cursor-pointer text-left text-lm-gray-900 dark:text-dm-gray-100"
					onClick={toggleExpanded}
					aria-expanded={expanded}
				>
					{expanded ? '▼' : '▶'} {name && `"${name}"`}: {'{'}Object(
					{keys.length}){'}'}
				</button>
				{expanded &&
					keys.map((key) => (
						<JsonViewer
							key={key}
							name={key}
							value={value[key]}
							depth={depth + 1}
						/>
					))}
			</div>
		);
	}

	if (typeof value === 'string') {
		const shouldTruncate = value.length > MAX_STRING_LENGTH;
		const displayValue =
			showFullString || !shouldTruncate
				? `"${value}"`
				: `"${value.slice(0, MAX_STRING_LENGTH)}..."`;

		return (
			<div className={`${indentClass} break-all`}>
				<span className="text-lm-gray-800 dark:text-dm-gray-200">
					{name && `"${name}"`}:
				</span>{' '}
				<span className="text-lm-green dark:text-dm-green">{displayValue}</span>
				{shouldTruncate && (
					<button
						onClick={toggleString}
						className="ml-2 text-xs text-lm-gray-900 dark:text-dm-gray-100 underline"
					>
						{showFullString
							? `${t('common.showLess')}`
							: `${t('common.showMore')}`}
					</button>
				)}
			</div>
		);
	}

	let displayValue: ReactNode = null;
	let valueClass = 'text-lm-green dark:text-dm-green';

	if (typeof value === 'number') {
		valueClass = 'text-lm-yellow dark:text-dm-yellow';
		displayValue = value;
	} else if (typeof value === 'boolean') {
		valueClass = 'text-lm-pink dark:text-dm-pink';
		displayValue = value ? 'true' : 'false';
	} else if (value === null) {
		valueClass = '';
	}

	return (
		<div className={`${indentClass}`}>
			<span className="text-lm-gray-800 dark:text-dm-gray-200">
				{name && `"${name}"`}:
			</span>{' '}
			<span className={valueClass}>{displayValue}</span>
		</div>
	);
};

export default JsonViewer;
