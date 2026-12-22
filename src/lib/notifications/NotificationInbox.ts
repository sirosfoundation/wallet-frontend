import type { NotificationInboxOptions, NotificationStorage } from './types';
import type { StoredNotification } from './resources';
import { sameEntries } from './utils';
import { parseNotificationEntry } from '@/services/extensions/notifications';

/**
 * The notifications currently in storage. Producers add notifications to storage directly.
 */
export class NotificationInbox {
	readonly #storage: NotificationStorage;
	readonly #unsubscribeStorage: () => void;

	#notifications: readonly StoredNotification[] = [];
	/**
	 * Raw entries keyed by id, to skip parsing when nothing changed.
	 */
	#rawEntries: Record<string, string> = {};

	readonly #listeners = new Set<() => void>();

	constructor({ storage }: NotificationInboxOptions) {
		this.#storage = storage;
		this.#unsubscribeStorage = storage.onChange(() => this.#refresh());
		this.#refresh();
	}

	/**
	 * return an unsubscribe function.
	 */
	public subscribe(listener: () => void): () => void {
		this.#listeners.add(listener);

		return () => this.#listeners.delete(listener);
	}

	/**
	 * return the same list until the notifications change.
	 */
	public getSnapshot(): readonly StoredNotification[] {
		return this.#notifications;
	}

	/**
	 * delete the notifications in a single write.
	 */
	public async dismiss(ids: string[]): Promise<void> {
		if (!ids.length) return;

		await this.#storage.remove(ids);

		// read() may still return the removed entries until onChange fires.
		this.#setNotifications(
			this.#notifications.filter(({ id }) => !ids.includes(id)),
		);
	}

	public dispose(): void {
		this.#unsubscribeStorage();
		this.#listeners.clear();
		this.#notifications = [];
		this.#rawEntries = {};
	}

	/**
	 * re-read entries and notify listeners only on change.
	 */
	#refresh(): void {
		const raw = this.#storage.read() ?? {};
		if (sameEntries(raw, this.#rawEntries)) return;
		this.#rawEntries = raw;

		this.#setNotifications(
			Object.entries(raw).flatMap(([id, value]) => {
				const notification = parseNotificationEntry(id, value);
				return notification ? [notification] : [];
			}),
		);
	}

	#setNotifications(notifications: readonly StoredNotification[]): void {
		this.#notifications = notifications;
		for (const listener of this.#listeners) listener();
	}
}
