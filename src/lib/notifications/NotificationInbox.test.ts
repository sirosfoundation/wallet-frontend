import { describe, expect, it, vi } from 'vitest';
import { NotificationInbox } from './NotificationInbox';
import { NotificationSubjectKind, NotificationType } from './resources';
import type { NotificationStorage } from './types';

describe('NotificationInbox', () => {
	it('reads the stored notifications on construction', () => {
		const storage = fakeStorage({ a: entry('1') });

		const inbox = new NotificationInbox({ storage });

		expect(inbox.getSnapshot()).toEqual([notification('a', '1')]);
	});

	it('uses the entry key as the id', () => {
		const storage = fakeStorage({ a: JSON.stringify({ ...JSON.parse(entry('1')), id: 'other' }) });

		const inbox = new NotificationInbox({ storage });

		expect(inbox.getSnapshot()[0].id).toBe('a');
	});

	it('skips broken and unknown entries without removing them', () => {
		const storage = fakeStorage({
			a: entry('1'),
			broken: '{not json',
			unknown: JSON.stringify({ type: 'something-new', createdAt: 1, subject: {}, payload: {} }),
		});

		const inbox = new NotificationInbox({ storage });

		expect(inbox.getSnapshot().map((n) => n.id)).toEqual(['a']);
		expect(storage.remove).not.toHaveBeenCalled();
	});

	it('starts empty when storage has nothing', () => {
		const inbox = new NotificationInbox({ storage: fakeStorage(undefined) });

		expect(inbox.getSnapshot()).toEqual([]);
	});

	it('returns the same list until the notifications change', () => {
		const storage = fakeStorage({ a: entry('1') });
		const inbox = new NotificationInbox({ storage });
		const before = inbox.getSnapshot();

		storage.change({ a: entry('1') });

		expect(inbox.getSnapshot()).toBe(before);
	});

	it('re-reads storage and tells listeners when entries change', () => {
		const storage = fakeStorage({ a: entry('1') });
		const inbox = new NotificationInbox({ storage });
		const listener = vi.fn();
		inbox.subscribe(listener);

		storage.change({ a: entry('1'), b: entry('2') });

		expect(listener).toHaveBeenCalledTimes(1);
		expect(inbox.getSnapshot().map((n) => n.id)).toEqual(['a', 'b']);
	});

	it('does not tell listeners when storage changed but the entries did not', () => {
		const storage = fakeStorage({ a: entry('1') });
		const inbox = new NotificationInbox({ storage });
		const listener = vi.fn();
		inbox.subscribe(listener);

		storage.change({ a: entry('1') });

		expect(listener).not.toHaveBeenCalled();
	});

	it('stops telling a listener after it unsubscribes', () => {
		const storage = fakeStorage({});
		const inbox = new NotificationInbox({ storage });
		const listener = vi.fn();
		const unsubscribe = inbox.subscribe(listener);

		unsubscribe();
		storage.change({ a: entry('1') });

		expect(listener).not.toHaveBeenCalled();
	});

	it('removes dismissed notifications from storage', async () => {
		const storage = fakeStorage({ a: entry('1'), b: entry('2') });
		const inbox = new NotificationInbox({ storage });

		await inbox.dismiss(['a']);

		expect(storage.remove).toHaveBeenCalledWith(['a']);
	});

	it('drops dismissed notifications right away, before storage reports the change', async () => {
		const storage = fakeStorage({ a: entry('1'), b: entry('2') });
		const inbox = new NotificationInbox({ storage });
		const listener = vi.fn();
		inbox.subscribe(listener);

		await inbox.dismiss(['a']);

		expect(inbox.getSnapshot().map((n) => n.id)).toEqual(['b']);
		expect(listener).toHaveBeenCalledTimes(1);
	});

	it('keeps the notifications when removing them fails', async () => {
		const storage = fakeStorage({ a: entry('1') });
		vi.mocked(storage.remove).mockRejectedValue(new Error('offline'));
		const inbox = new NotificationInbox({ storage });

		await expect(inbox.dismiss(['a'])).rejects.toThrow('offline');

		expect(inbox.getSnapshot().map((n) => n.id)).toEqual(['a']);
	});

	it('does nothing when dismissing no notifications', async () => {
		const storage = fakeStorage({ a: entry('1') });
		const inbox = new NotificationInbox({ storage });

		await inbox.dismiss([]);

		expect(storage.remove).not.toHaveBeenCalled();
	});

	it('stops reading storage and clears its list on dispose', () => {
		const storage = fakeStorage({ a: entry('1') });
		const inbox = new NotificationInbox({ storage });
		const listener = vi.fn();
		inbox.subscribe(listener);

		inbox.dispose();
		storage.change({ a: entry('1'), b: entry('2') });

		expect(inbox.getSnapshot()).toEqual([]);
		expect(listener).not.toHaveBeenCalled();
	});
});

function fakeStorage(
	initial: Record<string, string> | undefined,
): NotificationStorage & { change(entries: Record<string, string>): void } {
	let entries = initial;
	const listeners = new Set<() => void>();

	return {
		read: () => entries,
		remove: vi.fn(async () => {}),
		onChange(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		change(next) {
			entries = next;
			for (const listener of listeners) listener();
		},
	};
}

function entry(batchId: string): string {
	return JSON.stringify({
		type: NotificationType.CREDENTIAL_CHANGED,
		createdAt: 1000,
		subject: { kind: NotificationSubjectKind.CREDENTIAL, id: batchId },
		payload: { changes: [] },
	});
}

function notification(id: string, batchId: string) {
	return { id, ...JSON.parse(entry(batchId)) };
}
