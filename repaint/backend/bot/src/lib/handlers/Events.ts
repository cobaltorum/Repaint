import { ClientEvents } from "@repaint/discord-core";
import { client, log } from "@root/Runtime.js";
import { loadHandlers } from "@handlers/Commands.js";
import { MigrationLock } from "@lib/MigrationLock.js";

export abstract class EventListener<Event extends keyof ClientEvents> {
	/**
	 * The client that owns this listener.
	 */
	public readonly client = client;

	/**
	 * The Client event handled by this listener.
	 */
	public readonly event: Event;

	/**
	 * Whether this listener should run only once.
	 */
	public readonly once: boolean;

	/**
	 * Constructs a new EventListener instance.
	 *
	 * @param event The Client event handled by the listener.
	 * @param once Whether the listener should run only once.
	 * @returns A new EventListener instance.
	 */
	public constructor(event: Event, once = false) {
		this.event = event;
		this.once = once;
	}

	/**
	 * Executes the listener.
	 *
	 * @param args The arguments emitted by Client for this event.
	 * @returns Unknown.
	 */
	public abstract execute(...args: unknown[]): Promise<unknown> | unknown;
}

export class EventListenerManager {
	/**
	 * Loads event listeners and mounts them on the shared client.
	 */
	public static async mount(): Promise<void> {
		const directory = new URL("../../events/", import.meta.url);
		const listeners = await loadHandlers(directory, EventListener);

		for (const listener of listeners) {
			if (listener.once)
				client.once(listener.event, (...args: unknown[]) => listener.execute(...args));
			else
				client.on(listener.event, (...args: unknown[]) =>
					MigrationLock.ignores(listener.event, args)
						? null
						: listener.execute(...args)
				);
		}

		log.info({ count: listeners.length }, "Successfully mounted event listeners.");
	}
}
