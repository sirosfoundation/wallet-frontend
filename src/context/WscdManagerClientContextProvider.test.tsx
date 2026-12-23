import { describe, it, expect, vi, beforeEach } from 'vitest';
import React from 'react';
import { render, act } from '@testing-library/react';
import { WscdManagerClientContextProvider } from './WscdManagerClientContextProvider';
import { WscdManagerClientContext } from './WscdManagerClientContext';
import {
	PrivateDataContext,
	type PrivateDataContextValue,
} from './PrivateDataContext';

const hoisted = vi.hoisted(() => ({
	instance: null as null | {
		importer?: () => unknown;
		exporter?: (container: unknown) => Promise<void>;
		dispose: ReturnType<typeof vi.fn>;
	},
}));

vi.mock('@/lib/wscd-manager', () => ({
	ExportedWscdContainerSchema: { parse: (container: unknown) => container },
	WscdManagerClient: class {
		importer?: () => unknown;
		exporter?: (container: unknown) => Promise<void>;
		dispose = vi.fn().mockResolvedValue(undefined);

		constructor() {
			hoisted.instance = this;
		}

		setContainerImporter(cb: () => unknown) {
			this.importer = cb;
		}

		setContainerExporter(cb: (container: unknown) => Promise<void>) {
			this.exporter = cb;
		}
	},
}));

let value: PrivateDataContextValue;

beforeEach(() => {
	vi.clearAllMocks();
	hoisted.instance = null;

	value = {
		isOpen: true,
		privateData: {
			exportToWscdContainer: vi.fn(() => ({ container: true })),
			importFromWscdContainer: vi.fn(async () => {}),
		},
	} as unknown as PrivateDataContextValue;
});

function renderProvider() {
	const seen: Array<unknown> = [];

	function Probe() {
		const ctx = React.useContext(WscdManagerClientContext);
		seen.push(ctx?.wscdManagerClient ?? null);
		return null;
	}

	const utils = render(
		<PrivateDataContext.Provider value={value}>
			<WscdManagerClientContextProvider>
				<Probe />
			</WscdManagerClientContextProvider>
		</PrivateDataContext.Provider>,
	);

	return { ...utils, seen };
}

describe('WscdManagerClientContextProvider', () => {
	it('exposes null on first render and the client after the init effect', () => {
		const { seen } = renderProvider();

		expect(seen[0]).toBeNull();
		expect(seen[seen.length - 1]).toBe(hoisted.instance);
	});

	it('wires the importer to the private data export', async () => {
		renderProvider();

		await act(async () => {
			await hoisted.instance!.importer!();
		});

		expect(value.privateData.exportToWscdContainer).toHaveBeenCalledTimes(1);
	});

	it('wires the exporter to the private data import', async () => {
		renderProvider();

		await act(async () => {
			await hoisted.instance!.exporter!({ container: true });
		});

		expect(value.privateData.importFromWscdContainer)
			.toHaveBeenCalledWith({ container: true });
	});

	it('disposes the client on unmount', () => {
		const { unmount } = renderProvider();
		const { dispose } = hoisted.instance!;

		act(() => {
			unmount();
		});

		expect(dispose).toHaveBeenCalledTimes(1);
	});
});
