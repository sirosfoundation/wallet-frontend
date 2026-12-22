import { describe, it, expect, vi, beforeEach } from 'vitest';
import React from 'react';
import { render, act } from '@testing-library/react';
import { WscdManagerClientContextProvider } from './WscdManagerClientContextProvider';
import { WscdManagerClientContext } from './WscdManagerClientContext';
import SessionContext, { SessionContextValue } from './SessionContext';

const hoisted = vi.hoisted(() => ({
	instance: null as null | {
		importer?: () => unknown;
		exporter?: (container: unknown) => Promise<void>;
		dispose: ReturnType<typeof vi.fn>;
	},
}));

vi.mock('@/lib/wscd-manager', () => ({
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

const order: string[] = [];
let commit: ReturnType<typeof vi.fn>;
let session: SessionContextValue;

beforeEach(() => {
	vi.clearAllMocks();
	hoisted.instance = null;
	order.length = 0;

	commit = vi.fn(async () => {
		order.push('commit');
	});

	session = {
		api: {
			updatePrivateData: vi.fn(async () => {
				order.push('update');
			}),
		},
		keystore: {
			getWalletSession: vi.fn(() => 1),
			exportToWscdContainer: vi.fn(async () => ({ container: true })),
			importFromWscdContainer: vi.fn(async () => {
				order.push('import');
				return [null, { private: 'data' }, commit];
			}),
		},
	} as unknown as SessionContextValue;
});

function renderProvider() {
	const seen: Array<unknown> = [];

	function Probe() {
		const ctx = React.useContext(WscdManagerClientContext);
		seen.push(ctx?.wscdManagerClient ?? null);
		return null;
	}

	const content = () => (
		<SessionContext.Provider value={{ ...session }}>
			<WscdManagerClientContextProvider>
				<Probe />
			</WscdManagerClientContextProvider>
		</SessionContext.Provider>
	);
	const utils = render(content());

	return { ...utils, seen, update: () => utils.rerender(content()) };
}

describe('WscdManagerClientContextProvider', () => {
	it('exposes null on first render and the client after the init effect', () => {
		const { seen } = renderProvider();

		expect(seen[0]).toBeNull();
		expect(seen[seen.length - 1]).toBe(hoisted.instance);
	});

	it('wires the importer to the keystore container export', async () => {
		renderProvider();

		await act(async () => {
			await hoisted.instance!.importer!();
		});

		expect(session.keystore.exportToWscdContainer).toHaveBeenCalledTimes(1);
	});

	it('runs the exporter as import -> updatePrivateData -> commit, in order', async () => {
		renderProvider();

		await act(async () => {
			await hoisted.instance!.exporter!({ container: true });
		});

		expect(order).toEqual(['import', 'update', 'commit']);
		expect(session.api.updatePrivateData).toHaveBeenCalledWith({ private: 'data' });
		expect(commit).toHaveBeenCalledTimes(1);
	});

	it('retires pending writes and the old client when the same account unlocks again', async () => {
		const { update } = renderProvider();
		const previous = hoisted.instance!;
		const pending = previous.exporter!({ container: true });
		vi.mocked(session.keystore.getWalletSession).mockReturnValue(2);
		update();
		await expect(pending).rejects.toThrow('Wallet session ended');
		expect(order).toEqual(['import']);
		expect(previous.dispose).toHaveBeenCalledOnce();
		expect(hoisted.instance).not.toBe(previous);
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
