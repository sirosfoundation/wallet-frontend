import { describe, it, expect, vi } from 'vitest';
import { dispatchCredentialNotifications } from '../utils/credentialNotifications';

// ─── dispatchCredentialNotifications ──────────────────────────────────────────

describe('dispatchCredentialNotifications', () => {
	it('is a no-op when transport is null', () => {
		expect(() => {
			dispatchCredentialNotifications(null, [{ format: 'vc+sd-jwt', credential: 'eyJ...', notificationId: 'n1' }], 'flow-1');
		}).not.toThrow();
	});

	it('is a no-op when transport is undefined', () => {
		expect(() => {
			dispatchCredentialNotifications(undefined, [], 'flow-1');
		}).not.toThrow();
	});

	it('is a no-op when flowId is undefined', () => {
		const transport = { sendCredentialNotification: vi.fn() } as any;
		dispatchCredentialNotifications(transport, [{ format: 'vc+sd-jwt', credential: 'eyJ...', notificationId: 'n1' }], undefined);
		expect(transport.sendCredentialNotification).not.toHaveBeenCalled();
	});

	it('is a no-op when flowId is empty string', () => {
		const transport = { sendCredentialNotification: vi.fn() } as any;
		dispatchCredentialNotifications(transport, [{ format: 'vc+sd-jwt', credential: 'eyJ...', notificationId: 'n1' }], '');
		expect(transport.sendCredentialNotification).not.toHaveBeenCalled();
	});

	it('is a no-op when credentials is undefined', () => {
		const transport = { sendCredentialNotification: vi.fn() } as any;
		dispatchCredentialNotifications(transport, undefined, 'flow-1');
		expect(transport.sendCredentialNotification).not.toHaveBeenCalled();
	});

	it('is a no-op when credentials is empty', () => {
		const transport = { sendCredentialNotification: vi.fn() } as any;
		dispatchCredentialNotifications(transport, [], 'flow-1');
		expect(transport.sendCredentialNotification).not.toHaveBeenCalled();
	});

	it('skips credentials without notificationId', () => {
		const transport = { sendCredentialNotification: vi.fn() } as any;
		dispatchCredentialNotifications(
			transport,
			[{ format: 'vc+sd-jwt', credential: 'eyJ...' }],
			'flow-1',
		);
		expect(transport.sendCredentialNotification).not.toHaveBeenCalled();
	});

	it('sends a single notification for a batch sharing one notificationId', () => {
		const transport = { sendCredentialNotification: vi.fn() } as any;
		dispatchCredentialNotifications(
			transport,
			[
				{ format: 'vc+sd-jwt', credential: 'eyJ1', notificationId: 'notif-1' },
				{ format: 'vc+sd-jwt', credential: 'eyJ2', notificationId: 'notif-1' },
				{ format: 'vc+sd-jwt', credential: 'eyJ3', notificationId: 'notif-1' },
			],
			'flow-42',
		);
		expect(transport.sendCredentialNotification).toHaveBeenCalledTimes(1);
		expect(transport.sendCredentialNotification).toHaveBeenCalledWith('flow-42', 'notif-1', 'credential_accepted');
	});
});
