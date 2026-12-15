export type NotificationInboxOptions = {
	storage: NotificationStorage;
};

export type NotificationStorage = {
	/**
	 * Raw org.siros.notifications entries (id -> serialized notification), if any.
	 */
	read(): Record<string, string> | undefined;
	/**
	 * Delete the entries in a single write.
	 */
	remove(ids: string[]): Promise<void>;
	/**
	 * Call the listener whenever the stored entries may have changed.
	 */
	onChange(listener: () => void): () => void;
};
