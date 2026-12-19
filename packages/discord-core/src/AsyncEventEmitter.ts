/**
 * A typed async event emitter adapted and modified from `@vladfrangu/async_event_emitter`.
 */
import { inspect } from "node-inspect-extracted";

/**
 * The set of event names an AsyncEventEmitter can emit.
 */
type EventKey<Events> = keyof Events | keyof AsyncEventEmitterPredefinedEvents;

/**
 * The listener function type for a specific event.
 */
type ListenerFor<Events, EventName extends PropertyKey> = (
	...args: EventParameters<Events, EventName>
) => unknown;

/**
 * Resolves the argument tuple for a specific event.
 */
type EventParameters<
	Events,
	EventName extends PropertyKey
> = EventName extends keyof AsyncEventEmitterPredefinedEvents
	? EventName extends keyof Events
		? AsyncEventEmitterPredefinedEvents[EventName] | Extract<Events[EventName], unknown[]>
		: AsyncEventEmitterPredefinedEvents[EventName]
	: EventName extends keyof Events
		? Extract<Events[EventName], unknown[]>
		: unknown[];

/**
 * Resolves the argument tuple for an event on an AsyncEventEmitter instance.
 */
export type GetAsyncEventEmitterEventParameters<
	EE,
	EventName extends PropertyKey | keyof AsyncEventEmitterPredefinedEvents
> = EE extends AsyncEventEmitter<infer Events> ? EventParameters<Events, EventName> : unknown[];

/**
 * Resolves the internal listener type for an event on an AsyncEventEmitter instance.
 */
export type AsyncEventEmitterInternalListenerForEvent<
	EE,
	EventName extends PropertyKey | keyof AsyncEventEmitterPredefinedEvents
> = Listener<GetAsyncEventEmitterEventParameters<EE, EventName>>;

/**
 * Resolves the public listener function type for an event on an AsyncEventEmitter instance.
 */
export type AsyncEventEmitterListenerForEvent<
	EE,
	EventName extends PropertyKey | keyof AsyncEventEmitterPredefinedEvents
> = Exclude<AsyncEventEmitterInternalListenerForEvent<EE, EventName>["listener"], undefined>;

const brandSymbol = Symbol.for("async-event-emitter.ts-brand");
const kCapturePromiseRejections = Symbol.for("async-event-emitter.ts-capture-promise-rejections");

/**
 * A typed event emitter with Node-compatible listener helpers and promise rejection handling.
 */
export class AsyncEventEmitter<Events extends object = object> {
	/**
	 * This field doesn't actually exist, it's just a way to make TS properly infer the events from classes that extend AsyncEventEmitter
	 *
	 * @internal
	 */
	protected readonly [brandSymbol]!: Events;

	/**
	 * A map of event names to their registered listeners.
	 *
	 * @internal
	 */
	private readonly _events = new Map<PropertyKey, Listener[]>();

	/**
	 * A set of event names that have already emitted max listener warnings.
	 *
	 * @internal
	 */
	private _maxListenerWarnings: Set<PropertyKey> | null = null;

	/**
	 * A set of async listener results that have not settled yet.
	 *
	 * @internal
	 */
	private _pendingPromises: Set<Promise<unknown>> | null = null;

	/**
	 * The listener count that triggers a memory leak warning.
	 *
	 * @internal
	 */
	private _maxListeners = 10;

	/**
	 * Whether rejected listener promises should be emitted as error events.
	 *
	 * @internal
	 */
	private [kCapturePromiseRejections] = true;

	/**
	 * Adds a listener to the end of the listener array for an event.
	 *
	 * @param eventName The event to listen to.
	 * @param listener The listener to call when the event is emitted.
	 */
	public addListener<K extends EventKey<Events>>(
		eventName: K,
		listener: ListenerFor<Events, K>
	): this;

	public addListener<K extends string | symbol>(
		eventName: K,
		listener: ListenerFor<Events, K>
	): this;

	public addListener(eventName: PropertyKey, listener: (...args: unknown[]) => unknown): this {
		validateListener(listener);
		return this._addListener(eventName, listener, false, false);
	}

	/**
	 * Alias for {@link addListener}.
	 */
	public on<K extends EventKey<Events>>(eventName: K, listener: ListenerFor<Events, K>): this;

	public on<K extends string | symbol>(eventName: K, listener: ListenerFor<Events, K>): this;

	public on(eventName: PropertyKey, listener: (...args: unknown[]) => unknown): this {
		return this.addListener(eventName as string | symbol, listener);
	}

	/**
	 * Adds a one-time listener for an event.
	 *
	 * @param eventName The event to listen to.
	 * @param listener The listener to call once.
	 */
	public once<K extends EventKey<Events>>(eventName: K, listener: ListenerFor<Events, K>): this;

	public once<K extends string | symbol>(eventName: K, listener: ListenerFor<Events, K>): this;

	public once(eventName: PropertyKey, listener: (...args: unknown[]) => unknown): this {
		validateListener(listener);
		return this._addListener(eventName, listener, false, true);
	}

	/**
	 * Adds a listener to the beginning of the listener array for an event.
	 *
	 * @param eventName The event to listen to.
	 * @param listener The listener to call when the event is emitted.
	 */
	public prependListener<K extends EventKey<Events>>(
		eventName: K,
		listener: ListenerFor<Events, K>
	): this;

	public prependListener<K extends string | symbol>(
		eventName: K,
		listener: ListenerFor<Events, K>
	): this;

	public prependListener(
		eventName: PropertyKey,
		listener: (...args: unknown[]) => unknown
	): this {
		validateListener(listener);
		return this._addListener(eventName, listener, true, false);
	}

	/**
	 * Adds a one-time listener to the beginning of the listener array for an event.
	 *
	 * @param eventName The event to listen to.
	 * @param listener The listener to call once.
	 */
	public prependOnceListener<K extends EventKey<Events>>(
		eventName: K,
		listener: ListenerFor<Events, K>
	): this;

	public prependOnceListener<K extends string | symbol>(
		eventName: K,
		listener: ListenerFor<Events, K>
	): this;

	public prependOnceListener(
		eventName: PropertyKey,
		listener: (...args: unknown[]) => unknown
	): this {
		validateListener(listener);
		return this._addListener(eventName, listener, true, true);
	}

	/**
	 * Removes a listener from an event.
	 *
	 * @param eventName The event to remove the listener from.
	 * @param listener The listener to remove.
	 */
	public removeListener<K extends EventKey<Events>>(
		eventName: K,
		listener: ListenerFor<Events, K>
	): this;

	public removeListener<K extends string | symbol>(
		eventName: K,
		listener: ListenerFor<Events, K>
	): this;

	public removeListener(
		eventName: PropertyKey,
		listener: (...args: unknown[]) => unknown
	): this {
		validateListener(listener);

		const listeners = this._events.get(eventName);
		if (listeners === undefined) {
			return this;
		}

		let index = -1;
		for (let i = listeners.length - 1; i >= 0; i--) {
			const entry = listeners[i]!;
			if (entry === listener || entry.listener === listener) {
				index = i;
				break;
			}
		}

		if (index === -1) {
			return this;
		}

		const removed = listeners[index]!;
		for (let i = index; i < listeners.length - 1; i++) {
			listeners[i] = listeners[i + 1]!;
		}
		listeners.pop();
		if (listeners.length === 0) {
			this._events.delete(eventName);
			this._maxListenerWarnings?.delete(eventName);
		}

		if (eventName !== "removeListener" && this._events.has("removeListener")) {
			this._emitMetaEvent("removeListener", eventName, removed.listener ?? removed);
		}

		return this;
	}

	/**
	 * Alias for {@link removeListener}.
	 */
	public off<K extends EventKey<Events>>(eventName: K, listener: ListenerFor<Events, K>): this;

	public off<K extends string | symbol>(eventName: K, listener: ListenerFor<Events, K>): this;

	public off(eventName: PropertyKey, listener: (...args: unknown[]) => unknown): this {
		return this.removeListener(eventName as string | symbol, listener);
	}

	/**
	 * Removes all listeners, or all listeners for a specific event.
	 *
	 * @param event The event to remove listeners for.
	 */
	public removeAllListeners<K extends EventKey<Events>>(event: K): this;
	public removeAllListeners<K extends EventKey<Events>>(event?: K): this;
	public removeAllListeners(event: string | symbol): this;
	public removeAllListeners(event?: string | symbol): this;

	public removeAllListeners(event?: PropertyKey): this {
		if (event !== undefined) {
			return this._removeAllListenersFor(event);
		}

		if (!this._events.has("removeListener")) {
			this._events.clear();
			this._maxListenerWarnings?.clear();
			return this;
		}

		for (const eventName of this.eventNames()) {
			if (eventName !== "removeListener") {
				this._removeAllListenersFor(eventName);
			}
		}

		this._removeAllListenersFor("removeListener");
		return this;
	}

	/**
	 * Sets the listener count that triggers a memory leak warning.
	 *
	 * @param n The maximum listener count. Use `0` to disable warnings.
	 */
	public setMaxListeners(n: number): this {
		if (typeof n !== "number" || n < 0 || Number.isNaN(n)) {
			throw new RangeError(
				`Expected a non-negative number for "setMaxListeners", got ${n} instead`
			);
		}

		this._maxListeners = n;
		return this;
	}

	/**
	 * Returns the listener count that triggers a memory leak warning.
	 */
	public getMaxListeners(): number {
		return this._maxListeners;
	}

	/**
	 * Returns the listeners registered for an event.
	 *
	 * @param eventName The event to get listeners for.
	 */
	public listeners<K extends EventKey<Events>>(eventName: K): ListenerFor<Events, K>[];

	public listeners<K extends string | symbol>(eventName: K): ListenerFor<Events, K>[];

	public listeners<K extends string | symbol>(eventName: K): ListenerFor<Events, K>[] {
		const rawListeners = this._events.get(eventName);
		if (!rawListeners) return [];

		const listeners: ListenerFor<Events, K>[] = [];
		for (const listener of rawListeners) {
			listeners.push((listener.listener ?? listener) as ListenerFor<Events, K>);
		}
		return listeners;
	}

	/**
	 * Returns the raw listeners registered for an event, including once wrappers.
	 *
	 * @param eventName The event to get listeners for.
	 */
	public rawListeners<K extends EventKey<Events>>(
		eventName: K
	): Listener<EventParameters<Events, K>>[];

	public rawListeners<K extends string | symbol>(
		eventName: K
	): Listener<EventParameters<Events, K>>[];

	public rawListeners<K extends string | symbol>(
		eventName: K
	): Listener<EventParameters<Events, K>>[] {
		return [...(this._events.get(eventName) ?? [])] as Listener<EventParameters<Events, K>>[];
	}

	/**
	 * Emits an event to all registered listeners.
	 *
	 * @param eventName The event to emit.
	 * @param args The arguments to pass to each listener.
	 */
	public emit<K extends EventKey<Events>>(
		eventName: K,
		...args: GetAsyncEventEmitterEventParameters<AsyncEventEmitter<Events>, K>
	): boolean;

	public emit<K extends string | symbol>(
		eventName: K,
		...args: GetAsyncEventEmitterEventParameters<AsyncEventEmitter<Events>, K>
	): boolean;

	public emit(eventName: PropertyKey, ...args: unknown[]): boolean {
		return this._emit(eventName, args);
	}

	/**
	 * Emits an event to all listeners without going through the public overloads.
	 *
	 * @param eventName The event to emit.
	 * @param args The arguments to pass to each listener.
	 * @returns Whether the event had listeners.
	 *
	 * @internal
	 */
	private _emit(eventName: PropertyKey, args: unknown[]): boolean {
		const listeners = this._events.get(eventName);

		if (listeners === undefined || listeners.length === 0) {
			if (eventName === "error") {
				throwUnhandledError(args[0]);
			}

			return false;
		}

		if (listeners.length === 1) {
			const result = listeners[0]!.apply(this, args);
			this._trackPromise(result);
			return true;
		}

		for (const listener of listeners.slice()) {
			const result = listener.apply(this, args);
			this._trackPromise(result);
		}

		return true;
	}

	/**
	 * Returns the number of listeners registered for an event.
	 *
	 * @param eventName The event to count listeners for.
	 */
	public listenerCount<K extends EventKey<Events>>(eventName: K): number;
	public listenerCount(eventName: string | symbol): number;

	public listenerCount(eventName: PropertyKey): number {
		return this._events.get(eventName)?.length ?? 0;
	}

	/**
	 * Returns the names of events that currently have listeners.
	 */
	public eventNames(): (string | symbol)[] &
		(keyof AsyncEventEmitterPredefinedEvents)[] &
		(keyof Events)[] {
		return [...this._events.keys()] as (string | symbol)[] &
			(keyof AsyncEventEmitterPredefinedEvents)[] &
			(keyof Events)[];
	}

	/**
	 * Waits for all currently pending async listener results to settle.
	 *
	 * @returns Whether any listener promises were pending.
	 */
	public async waitForAllListenersToComplete() {
		if (!this._pendingPromises?.size) {
			return false;
		}

		await Promise.allSettled(this._pendingPromises);
		return true;
	}

	/**
	 * The number of distinct async listener results that have not settled.
	 */
	public get pendingListenerCount(): number {
		return this._pendingPromises?.size ?? 0;
	}

	/**
	 * Adds a listener with optional prepend and once behavior.
	 *
	 * @param eventName The event to add the listener to.
	 * @param listener The listener to add.
	 * @param prepend Whether to add the listener to the beginning of the listener array.
	 * @param once Whether the listener should be removed after it is called once.
	 * @returns This emitter.
	 *
	 * @internal
	 */
	private _addListener(
		eventName: PropertyKey,
		listener: (...args: unknown[]) => unknown,
		prepend: boolean,
		once: boolean
	): this {
		const wrapped = once ? this._wrapOnceListener(eventName, listener) : listener;

		if (eventName !== "newListener" && this._events.has("newListener")) {
			this._emitMetaEvent("newListener", eventName, listener);
		}

		const listeners = this._events.get(eventName);
		if (listeners === undefined) {
			this._events.set(eventName, [wrapped as Listener]);
		} else if (prepend) {
			listeners.unshift(wrapped as Listener);
		} else {
			listeners.push(wrapped as Listener);
		}

		this._warnIfTooManyListeners(eventName);
		return this;
	}

	/**
	 * Removes all listeners for a specific event.
	 *
	 * @param eventName The event to remove listeners for.
	 * @returns This emitter.
	 *
	 * @internal
	 */
	private _removeAllListenersFor(eventName: PropertyKey): this {
		const listeners = this._events.get(eventName);
		if (listeners === undefined) {
			return this;
		}

		if (!this._events.has("removeListener") || eventName === "removeListener") {
			this._events.delete(eventName);
			this._maxListenerWarnings?.delete(eventName);
			return this;
		}

		while (listeners.length !== 0) {
			this.removeListener(eventName as string | symbol, listeners[listeners.length - 1]!);
		}

		return this;
	}

	/**
	 * Wraps a listener so it can only be called once.
	 *
	 * @param eventName The event this listener belongs to.
	 * @param listener The listener to wrap.
	 * @returns The wrapped listener.
	 *
	 * @internal
	 */
	private _wrapOnceListener(
		eventName: PropertyKey,
		listener: (...args: unknown[]) => unknown
	): Listener {
		let fired = false;

		const wrapped: Listener = (...args: unknown[]) => {
			if (fired) {
				return;
			}

			fired = true;
			this.removeListener(eventName as string | symbol, wrapped);
			return listener.apply(this, args);
		};

		wrapped.listener = listener;
		return wrapped;
	}

	/**
	 * Emits a warning when an event has more listeners than the configured limit.
	 *
	 * @param eventName The event to check.
	 *
	 * @internal
	 */
	private _warnIfTooManyListeners(eventName: PropertyKey) {
		const listenerCount = this.listenerCount(eventName as string | symbol);

		if (
			this._maxListeners === 0 ||
			listenerCount <= this._maxListeners ||
			this._maxListenerWarnings?.has(eventName)
		) {
			return;
		}

		(this._maxListenerWarnings ??= new Set()).add(eventName);
		console.warn(
			[
				`Possible AsyncEventEmitter memory leak detected. ${listenerCount} ${String(
					eventName
				)} listeners added to ${this.constructor.name}.`,
				"Use emitter.setMaxListeners() to increase the limit."
			].join(" ")
		);
	}

	/**
	 * Emits one of the Node-compatible listener lifecycle events.
	 *
	 * @param eventName The meta event to emit.
	 * @param targetEventName The event that had a listener added or removed.
	 * @param listener The listener that was added or removed.
	 *
	 * @internal
	 */
	private _emitMetaEvent(
		eventName: keyof AsyncEventEmitterPredefinedEvents,
		targetEventName: PropertyKey,
		listener: (...args: unknown[]) => unknown
	) {
		this.emit(eventName, targetEventName as string | symbol, listener);
	}

	/**
	 * Tracks a promise returned by a listener so rejections can be handled.
	 *
	 * @param result The value returned by a listener.
	 *
	 * @internal
	 */
	private _trackPromise(result: unknown) {
		if (!this[kCapturePromiseRejections] || !isPromiseLike(result)) {
			return;
		}

		const promise = Promise.resolve(result);
		(this._pendingPromises ??= new Set()).add(promise);

		void promise.then(
			() => this._settlePromise(promise),
			(error: unknown) => {
				this._settlePromise(promise);
				this._emitErrorFromRejection(error);
			}
		);
	}

	/**
	 * Removes a settled listener promise from the pending set.
	 *
	 * @param promise The settled listener promise.
	 *
	 * @internal
	 */
	private _settlePromise(promise: Promise<unknown>): void {
		const pending = this._pendingPromises;
		pending?.delete(promise);
		if (pending?.size === 0) this._pendingPromises = null;
	}

	/**
	 * Emits a rejected listener promise as an error event on a future turn.
	 *
	 * @param error The rejection reason to emit.
	 *
	 * @internal
	 */
	private _emitErrorFromRejection(error: unknown) {
		setTimeout(() => {
			try {
				this[kCapturePromiseRejections] = false;
				this._emit("error", [error]);
			} finally {
				this[kCapturePromiseRejections] = true;
			}
		}, 0);
	}

	/**
	 * Returns the number of listeners registered for an event on an emitter.
	 *
	 * @param emitter The emitter to inspect.
	 * @param eventName The event to count listeners for.
	 */
	public static listenerCount<
		EventMap extends object,
		EventName extends PropertyKey = keyof EventMap | keyof AsyncEventEmitterPredefinedEvents
	>(
		emitter: AsyncEventEmitter<EventMap>,
		eventName: EventName | keyof AsyncEventEmitterPredefinedEvents
	): number;

	public static listenerCount(
		emitter: AsyncEventEmitter<object>,
		eventName: string | symbol
	): number;

	public static listenerCount(emitter: AsyncEventEmitter<object>, eventName: string | symbol) {
		return emitter.listenerCount(eventName);
	}

	/**
	 * Resolves with the next emission of an event, or rejects if the emitter emits an error first.
	 *
	 * @param emitter The emitter to listen on.
	 * @param eventName The event to wait for.
	 * @param options Optional abort signal.
	 */
	public static async once<
		EventMap extends object,
		EventName extends PropertyKey = keyof EventMap | keyof AsyncEventEmitterPredefinedEvents
	>(
		emitter: AsyncEventEmitter<EventMap>,
		eventName: EventName,
		options?: AbortableMethods
	): Promise<GetAsyncEventEmitterEventParameters<AsyncEventEmitter<EventMap>, EventName>>;

	public static async once(
		emitter: AsyncEventEmitter<object>,
		eventName: string | symbol,
		options?: AbortableMethods
	): Promise<unknown[]>;

	public static async once(
		emitter: AsyncEventEmitter<object>,
		eventName: string | symbol,
		options: AbortableMethods = {}
	) {
		const { signal } = options;
		validateAbortSignal(signal);

		if (signal?.aborted) {
			throw new AbortError(undefined, { cause: getReason(signal) });
		}

		return new Promise<unknown[]>((resolve, reject) => {
			let settled = false;
			const cleanup = () => {
				settled = true;
				emitter.off(eventName, resolver);
				emitter.off("error", errorListener);
				signal?.removeEventListener("abort", abortListener);
			};

			const resolver = (...args: unknown[]) => {
				cleanup();
				resolve(args);
			};

			const errorListener = (error: unknown) => {
				cleanup();
				reject(error);
			};

			const abortListener = () => {
				cleanup();
				reject(new AbortError(undefined, { cause: getReason(signal) }));
			};

			try {
				emitter.once(eventName, resolver);
				if (eventName !== "error") emitter.once("error", errorListener);
				signal?.addEventListener("abort", abortListener, { once: true });
				if (signal?.aborted && !settled) abortListener();
				if (settled) cleanup();
			} catch (error) {
				cleanup();
				reject(error);
			}
		});
	}

	/**
	 * Creates an async iterator that yields each event emission as an argument tuple.
	 * Registration is immediate. Abort, error, return, and overflow discard queued events.
	 *
	 * @param emitter The emitter to listen on.
	 * @param eventName The event to iterate over.
	 * @param options Optional abort signal and queue limit.
	 */
	public static on<
		EventMap extends object,
		EventName extends PropertyKey = keyof EventMap | keyof AsyncEventEmitterPredefinedEvents
	>(
		emitter: AsyncEventEmitter<EventMap>,
		eventName: EventName,
		options?: AsyncIteratorOptions
	): AsyncEventIterator<
		GetAsyncEventEmitterEventParameters<AsyncEventEmitter<EventMap>, EventName>
	>;

	public static on(
		emitter: AsyncEventEmitter<object>,
		eventName: string | symbol,
		options?: AsyncIteratorOptions
	): AsyncEventIterator<unknown[]>;

	public static on(
		emitter: AsyncEventEmitter<object>,
		eventName: string | symbol,
		options: AsyncIteratorOptions = {}
	): AsyncEventIterator<unknown[]> {
		const { signal } = options;
		validateAbortSignal(signal);

		if (signal?.aborted) {
			throw new AbortError(undefined, { cause: getReason(signal) });
		}

		const maxBufferSize = options.maxBufferSize ?? 1_000;
		if (!Number.isSafeInteger(maxBufferSize) || maxBufferSize < 1) {
			throw new RangeError("maxBufferSize must be a positive safe integer.");
		}
		return createAsyncIterator(emitter, eventName, signal, maxBufferSize);
	}
}

/**
 * The predefined listener lifecycle events supported by AsyncEventEmitter.
 */
export interface AsyncEventEmitterPredefinedEvents {
	/**
	 * Emitted before a listener is added to an event.
	 */
	newListener: [eventName: string | symbol, listener: (...args: unknown[]) => unknown];
	/**
	 * Emitted after a listener is removed from an event.
	 */
	removeListener: [eventName: string | symbol, listener: (...args: unknown[]) => unknown];
}

/**
 * A listener function, optionally pointing back to the original listener it wraps.
 */
export interface Listener<Args extends unknown[] = unknown[]> {
	/**
	 * Handles an emitted event.
	 *
	 * @param args The event arguments.
	 * @returns A value ignored by the emitter.
	 */
	(...args: Args): unknown;

	/** The original listener wrapped by this function. */
	listener?: (...args: Args) => unknown;
}

/**
 * Options for emitter methods that can be cancelled with an AbortSignal.
 */
export interface AbortableMethods {
	/**
	 * The abort signal used to cancel the operation.
	 */
	signal?: AbortSignal;
}

/**
 * Limits retained event tuples and outstanding next() requests independently.
 */
export interface AsyncIteratorOptions extends AbortableMethods {
	/**
	 * Defaults to 1,000. Overflow closes the iterator with a RangeError.
	 */
	maxBufferSize?: number;
}

/**
 * An event iterator with explicit, immediately effective cancellation methods.
 */
export interface AsyncEventIterator<Args extends unknown[]> extends AsyncIterableIterator<
	Args,
	void
> {
	/** @returns The next emitted argument tuple. */
	next(): Promise<IteratorResult<Args, void>>;

	/** @returns The completed iterator result. */
	return(): Promise<IteratorResult<Args, void>>;

	/**
	 * Closes the iterator with an error.
	 *
	 * @param reason The error reported to pending and future consumers.
	 * @returns A promise rejected with the supplied reason.
	 */
	throw(reason?: unknown): Promise<IteratorResult<Args, void>>;
}

/**
 * The options to create an AbortError with.
 */
export interface AbortErrorOptions {
	/**
	 * The original reason the operation was aborted.
	 */
	cause?: unknown;
}

/**
 * Error thrown when an abort signal cancels an async emitter operation.
 */
export class AbortError extends Error {
	/**
	 * The Node-compatible abort error code.
	 */
	public readonly code = "ABORT_ERR";

	/**
	 * The name of this error.
	 */
	public override readonly name = "AbortError";

	/**
	 * Constructs a new AbortError instance.
	 *
	 * @param message The error message.
	 * @param options The options for this abort error.
	 * @returns A new AbortError instance.
	 */
	public constructor(
		message = "The operation was aborted",
		options: AbortErrorOptions | undefined = undefined
	) {
		if (options !== undefined && typeof options !== "object") {
			throw new TypeError(
				"Failed to create AbortError: options is not an object or undefined"
			);
		}

		super(message, options);
	}
}

/**
 * Creates an async iterator for repeated emissions of an event.
 *
 * @param emitter The emitter to listen on.
 * @param eventName The event to iterate over.
 * @param signal The abort signal used to stop the iterator.
 * @param maxBufferSize The maximum queued events or waiting consumers.
 * @returns An iterator that detaches listeners immediately when closed.
 */
function createAsyncIterator(
	emitter: AsyncEventEmitter<object>,
	eventName: string | symbol,
	signal: AbortSignal | undefined,
	maxBufferSize: number
): AsyncEventIterator<unknown[]> {
	const events: unknown[][] = [];
	const waiting: IteratorWaiter[] = [];
	let error: unknown;
	let hasError = false;
	let finished = false;

	const cleanup = () => {
		finished = true;
		events.length = 0;
		emitter.off(eventName, eventHandler);
		emitter.off("error", errorHandler);
		signal?.removeEventListener("abort", abortListener);
	};

	const finish = (failed: boolean, reason?: unknown) => {
		if (finished) return;
		hasError = failed;
		error = reason;
		cleanup();
		const consumers = waiting.splice(0);
		for (const waiter of consumers) {
			if (failed) waiter.reject(reason);
			else waiter.resolve({ done: true, value: undefined });
		}
		if (consumers.length > 0) {
			hasError = false;
			error = undefined;
		}
	};

	const eventHandler = (...args: unknown[]) => {
		if (finished) return;
		const waiter = waiting.shift();
		if (waiter) waiter.resolve({ done: false, value: args });
		else if (events.length >= maxBufferSize) {
			finish(true, new RangeError("Async event iterator buffer limit exceeded."));
		} else events.push(args);
	};

	const errorHandler = (err: unknown) => {
		finish(true, err);
	};

	const abortListener = () => {
		finish(true, new AbortError(undefined, { cause: getReason(signal) }));
	};

	try {
		emitter.on(eventName, eventHandler);
		if (eventName !== "error") emitter.on("error", errorHandler);
		signal?.addEventListener("abort", abortListener, { once: true });
		// Registration can invoke user-defined newListener hooks synchronously.
		if (signal?.aborted) abortListener();
		if (finished) cleanup();
	} catch (reason) {
		cleanup();
		throw reason;
	}

	return {
		[Symbol.asyncIterator]() {
			return this;
		},
		next() {
			if (hasError) {
				const reason = error;
				hasError = false;
				error = undefined;
				return Promise.reject(reason);
			}
			if (finished) return Promise.resolve({ done: true, value: undefined });
			const value = events.shift();
			if (value) return Promise.resolve({ done: false, value });
			if (waiting.length >= maxBufferSize) {
				const reason = new RangeError(
					"Async event iterator pending next() limit exceeded."
				);
				finish(true, reason);
				return Promise.reject(reason);
			}
			return new Promise((resolve, reject) => waiting.push({ resolve, reject }));
		},
		async return() {
			finish(false);
			hasError = false;
			error = undefined;
			return { done: true, value: undefined };
		},
		async throw(reason) {
			finish(true, reason);
			hasError = false;
			error = undefined;
			throw reason;
		}
	};
}

/**
 * A pending consumer waiting for the next async iterator value.
 */
interface IteratorWaiter {
	/**
	 * Resolves the pending iterator value, allowing the iterator to yield the next event arguments.
	 */
	resolve(value: IteratorResult<unknown[], void>): void;

	/**
	 * Rejects the pending iterator value, causing the iterator to throw the provided error on the next iteration.
	 */
	reject(reason: unknown): void;
}

/**
 * Validates that a value can be used as an event listener.
 *
 * @param input The value to validate.
 */
function validateListener(input: unknown): asserts input is Listener {
	if (typeof input !== "function") {
		throw new TypeError(`The listener argument must be a function. Received ${typeof input}`);
	}
}

/**
 * Validates that a value is either an AbortSignal or undefined.
 *
 * @param input The value to validate.
 */
function validateAbortSignal(input: unknown): asserts input is AbortSignal | undefined {
	if (input !== undefined && !(input instanceof AbortSignal)) {
		throw new TypeError(`The signal option must be an AbortSignal.`);
	}
}

/**
 * Checks whether a value behaves like a promise.
 *
 * @param input The value to check.
 * @returns Whether the value is promise-like.
 */
function isPromiseLike(input: unknown): input is PromiseLike<unknown> {
	return (
		typeof input === "object" &&
		input !== null &&
		"then" in input &&
		typeof input.then === "function"
	);
}

/**
 * Throws the Node-compatible error for an unhandled error event.
 *
 * @param error The error event payload.
 */
function throwUnhandledError(error: unknown): never {
	if (error instanceof Error) {
		throw error;
	}

	let stringifiedError: string;
	try {
		stringifiedError = inspect(error);
	} catch {
		stringifiedError = String(error);
	}

	const unhandledError = new Error(
		`Unhandled 'error' event emitted, received ${stringifiedError}`
	);
	(unhandledError as Error & { context: unknown }).context = error;

	throw unhandledError;
}

/**
 * Reads the abort reason from a signal.
 *
 * @param signal The signal to read from.
 * @returns The abort reason, if one exists.
 */
function getReason(signal: AbortSignal | undefined) {
	return (signal as (AbortSignal & { reason?: unknown }) | undefined)?.reason;
}
