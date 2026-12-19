import { patchStructure, replaceStructure } from "../structures/Utils.js";
import { LRUCache } from "lru-cache";

/**
 * Defines the retention policy for an object store.
 *
 * @remarks
 * - `None` stores never retain entries.
 * - `Map` stores retain entries indefinitely, until explicitly deleted.
 * - `LRU` stores retain entries according to a least-recently-used eviction policy, with optional maximum size and time-to-live.
 */
export type ObjectStorePolicy<Key = unknown, Value = unknown> =
	| {
			/** Disables retention for this store. */
			readonly strategy: "None";
	  }
	| {
			/** Retains entries in a standard map. */
			readonly strategy: "Map";

			/**
			 * Determines whether an entry may be retained. Entries failing this predicate are not
			 * retained, and a stored entry that stops passing is removed.
			 */
			readonly filter?: (value: Value, key: Key) => boolean;
	  }
	| {
			/** Retains entries in a least-recently-used cache. */
			readonly strategy: "LRU";

			/**
			 * Determines whether an entry may be retained. Entries failing this predicate are not
			 * retained, and a stored entry that stops passing is removed.
			 */
			readonly filter?: (value: Value, key: Key) => boolean;

			/** The maximum number of retained entries. */
			readonly max?: number;

			/** The number of milliseconds for which an entry remains valid. */
			readonly ttl?: number;

			/** Whether reads reset an entry's time-to-live age. */
			readonly updateAgeOnGet?: boolean;

			/**
			 * Determines whether an entry is exempt from expiration and capacity
			 * eviction.
			 *
			 * @remarks Pinned entries remain removable through {@link ObjectStore.delete},
			 * {@link ObjectStore.deleteWhere}, and {@link ObjectStore.clear}.
			 */
			readonly pin?: (value: Value, key: Key) => boolean;
	  };

/**
 * Lifecycle hooks for values retained by an object store.
 *
 * @template Key The type of the retained keys.
 * @template Value The type of the retained values.
 */
export interface ObjectStoreHooks<Key, Value> {
	/**
	 * Runs after the store retains a value.
	 *
	 * @param value The retained value.
	 * @param key The key associated with the value.
	 */
	onSet?(value: Value, key: Key): void;

	/**
	 * Runs when the store removes, replaces, expires, or evicts a value.
	 *
	 * @param value The value leaving the store.
	 * @param key The key associated with the value.
	 */
	onDelete?(value: Value, key: Key): void;
}

/**
 * Reports one unit of capacity for every retained object-store entry.
 *
 * @returns One unit of LRU capacity.
 */
const calculateEntrySize = (): number => 1;

/**
 * A generic object store that retains entries according to a specified retention policy.
 *
 * @template Key The type of the keys used to identify entries in the store.
 * @template Data The type of the data used to create new entries.
 * @template Value The type of the values stored in the object store.
 */
export class ObjectStore<
	/** The key for the object store. */
	Key extends NonNullable<unknown>,
	/** The data used to create new values. */
	Data extends object,
	/** The type of the values stored in the object store. */
	Value extends object,
	/** A partial API payload that can update an existing value. */
	Patch extends object = Data
> {
	/**
	 * The underlying storage for the object store.
	 *
	 * @internal
	 */
	private readonly _store: Map<Key, Value> | LRUCache<Key, Value> | null;

	/**
	 * Entries exempt from LRU expiration and capacity eviction.
	 *
	 * @internal
	 */
	private readonly _pinned: Map<Key, Value> | null;

	/**
	 * Determines whether an entry should be retained outside the LRU cache.
	 *
	 * @internal
	 */
	private readonly _pin?: (value: Value, key: Key) => boolean;

	/**
	 * Determines whether an entry may be retained at all.
	 *
	 * @internal
	 */
	private readonly _filter?: (value: Value, key: Key) => boolean;

	/**
	 * Whether an intentional storage migration should skip the LRU disposal hook.
	 *
	 * @internal
	 */
	private _suppressDispose = false;

	/**
	 * The factory function for creating new values when a key is not found in the store.
	 *
	 * @internal
	 */
	private readonly _create: (data: Readonly<Data>) => Value;

	/**
	 * Converts an API update payload into transformed structure fields.
	 *
	 * @internal
	 */
	private readonly _patch?: (data: Readonly<Patch>) => Partial<Value>;

	/**
	 * Lifecycle hooks invoked for retained values.
	 *
	 * @internal
	 */
	private readonly _hooks?: ObjectStoreHooks<Key, Value>;

	/** Optional identity reconciliation for cache-enabled writes, including weakly held identities. */
	private readonly _reconcile?: (data: Readonly<Data>) => Value;

	/**
	 * Constructs a new ObjectStore with the specified retention policy.
	 *
	 * @param create The factory function for creating new values when a key is not found in the store.
	 * @param policy The retention policy for the object store.
	 * @param patch The optional transformer for incomplete update payloads.
	 * @param hooks Hooks invoked when retained values enter or leave the store.
	 * @param reconcile Resolves shared identity for writes; transient upserts always use the factory.
	 * @returns A new ObjectStore instance.
	 */
	public constructor(
		create: (data: Readonly<Data>) => Value,
		policy: ObjectStorePolicy<Key, Value>,
		patch?: (data: Readonly<Patch>) => Partial<Value>,
		hooks?: ObjectStoreHooks<Key, Value>,
		reconcile?: (data: Readonly<Data>) => Value
	) {
		this._create = create;
		this._patch = patch;
		this._hooks = hooks;
		this._reconcile = reconcile;
		this._pin = policy.strategy === "LRU" ? policy.pin : undefined;
		this._filter = policy.strategy === "None" ? undefined : policy.filter;
		this._pinned = this._pin ? new Map<Key, Value>() : null;

		switch (policy.strategy) {
			case "None":
				this._store = null;
				break;
			case "Map":
				this._store = new Map<Key, Value>();
				break;
			case "LRU":
				this._store = new LRUCache<Key, Value>({
					maxSize: policy.max ?? 100_000,
					sizeCalculation: calculateEntrySize,
					ttl: policy.ttl ?? 0,
					ttlAutopurge: false,
					updateAgeOnGet: policy.updateAgeOnGet ?? true,
					dispose: (value, key) => {
						if (!this._suppressDispose) this._hooks?.onDelete?.(value, key);
					}
				});
				break;
		}

		if (policy.strategy === "LRU" && policy.ttl && policy.ttl > 0) {
			this._scheduleSweep(policy.ttl);
		}
	}

	/**
	 * The number of entries in the object store.
	 */
	public get size(): number {
		return (this._store?.size ?? 0) + (this._pinned?.size ?? 0);
	}

	/**
	 * Whether the object store is enabled (i.e., has a retention policy other than "None").
	 */
	public get enabled(): boolean {
		return this._store !== null;
	}

	/**
	 * Retrieves a value from the object store by its key.
	 *
	 * @param key The key of the value to retrieve.
	 * @returns The value associated with the key, or undefined if the key does not exist or the store is disabled.
	 */
	public get(key: Key): Value | undefined {
		return this._pinned?.get(key) ?? this._store?.get(key);
	}

	/**
	 * Retrieves a value without refreshing its recency if this is an LRU collection.
	 *
	 * @param key The key of the value to retrieve.
	 * @returns The value associated with the key, or undefined if the key does not exist or the store is disabled.
	 */
	public peek(key: Key): Value | undefined {
		return (
			this._pinned?.get(key) ??
			(this._store && "peek" in this._store
				? this._store.peek(key)
				: this._store?.get(key))
		);
	}

	/**
	 * Checks if a key exists in the object store.
	 *
	 * @param key The key to check for existence.
	 * @returns True if the key exists in the store, false otherwise.
	 */
	public has(key: Key): boolean {
		return (this._pinned?.has(key) ?? false) || (this._store?.has(key) ?? false);
	}

	/**
	 * Sets a value in the object store with the specified key.
	 *
	 * @param key The key of the value to set.
	 * @param value The value to set.
	 */
	public set(key: Key, value: Value): void {
		if (!this._store) return;

		const existing = this.peek(key);
		if (existing) this._hooks?.onDelete?.(existing, key);
		if (this._filter && !this._filter(value, key)) return this._discard(key);

		this._retain(key, value);
		this._hooks?.onSet?.(value, key);
	}

	/**
	 * Constructs a transformed value from complete API data, or applies that
	 * transformed value to the existing object while preserving its identity.
	 *
	 * @param key The key of the value to construct or patch.
	 * @param data The raw API payload to construct or patch from.
	 * @param cache Whether to retain the result in this store. Defaults
	 * to `true`. Pass `false` for a transient fetch that shouldn't overwrite
	 * or populate the cache.
	 * @returns The constructed or patched value. Always returned, whether
	 * or not it was cached.
	 */
	public upsert(key: Key, data: Readonly<Data>, cache = true): Value {
		const transformed = cache && this._reconcile ? this._reconcile(data) : this._create(data);
		if (!cache || !this._store) return transformed;

		const existing = this.peek(key);
		if (existing) this._hooks?.onDelete?.(existing, key);

		const value =
			existing && existing !== transformed
				? replaceStructure(existing, transformed)
				: transformed;

		if (this._filter && !this._filter(value, key)) {
			this._discard(key);
			return value;
		}

		this._retain(key, value);
		this._hooks?.onSet?.(value, key);
		return value;
	}

	/**
	 * Applies a partial API payload to an existing retained value.
	 *
	 * @remarks Unlike {@link upsert}, this method never constructs a value from
	 * incomplete data. The payload is transformed before it is applied.
	 * @returns The patched value, or `undefined` when the key is not retained.
	 */
	public patch(key: Key, data: Readonly<Patch>): Value | undefined {
		const existing = this.peek(key);
		if (!existing) return undefined;
		this._hooks?.onDelete?.(existing, key);

		const transformed = this._patch
			? this._patch(data)
			: this._create(data as unknown as Readonly<Data>);
		const value = patchStructure(existing, transformed);

		if (this._filter && !this._filter(value, key)) {
			this._discard(key);
			return value;
		}

		this._retain(key, value);
		this._hooks?.onSet?.(value, key);
		return value;
	}

	/**
	 * Deletes a value from the object store by its key.
	 *
	 * @param key The key of the value to delete.
	 * @returns True if the value was deleted, false if the key does not exist or the store is disabled.
	 */
	public delete(key: Key): boolean {
		if (!this._store) return false;
		const pinned = this._pinned?.get(key);

		if (pinned) {
			this._hooks?.onDelete?.(pinned, key);
			return this._pinned?.delete(key) ?? false;
		}

		const existing = this._store instanceof Map ? this._store.get(key) : undefined;
		const deleted = this._store.delete(key);
		if (deleted && existing) this._hooks?.onDelete?.(existing, key);

		return deleted;
	}

	/**
	 * Deletes values from the object store that match the specified predicate.
	 *
	 * @param predicate A function that takes a value and its key, and returns true if the value should be deleted.
	 * @returns The number of values deleted from the store.
	 */
	public deleteWhere(predicate: (value: Value, key: Key) => boolean): number {
		let deleted = 0;

		for (const [key, value] of this) {
			if (predicate(value, key) && this.delete(key)) deleted++;
		}

		return deleted;
	}

	/**
	 * Clears all entries from the object store.
	 *
	 * @remarks This method will remove all entries from the store, regardless of the retention policy.
	 * If the store is disabled (i.e., has a retention policy of "None"), this method will have no effect.
	 */
	public clear(): void {
		if (!this._store) return;

		if (this._pinned) {
			for (const [key, value] of this._pinned) this._hooks?.onDelete?.(value, key);
			this._pinned.clear();
		}

		if (this._store instanceof Map) {
			for (const [key, value] of this._store) this._hooks?.onDelete?.(value, key);
		}

		this._store.clear();
	}

	/**
	 * Iterates over retained entries.
	 *
	 * @returns An iterator over retained key-value pairs.
	 */
	public *[Symbol.iterator](): IterableIterator<[Key, Value]> {
		if (this._pinned) yield* this._pinned;
		if (this._store) yield* this._store;
	}

	/**
	 * Iterates over retained keys.
	 *
	 * @returns An iterator over retained keys.
	 */
	public *keys(): IterableIterator<Key> {
		for (const [key] of this) yield key;
	}

	/**
	 * Iterates over retained values.
	 *
	 * @returns An iterator over retained values.
	 */
	public *values(): IterableIterator<Value> {
		for (const [, value] of this) yield value;
	}

	/**
	 * Removes a value rejected by the filter without running removal hooks again.
	 *
	 * @param key The key of the rejected value.
	 *
	 * @internal
	 */
	private _discard(key: Key): void {
		this._pinned?.delete(key);
		if (!this._store?.has(key)) return;

		this._suppressDispose = true;

		try {
			this._store.delete(key);
		} finally {
			this._suppressDispose = false;
		}
	}

	/**
	 * Retains a value in pinned storage or the configured backing store.
	 *
	 * @param key The key associated with the value.
	 * @param value The value to retain.
	 *
	 * @internal
	 */
	private _retain(key: Key, value: Value): void {
		if (!this._store) return;

		if (this._pin?.(value, key)) {
			this._pinned?.set(key, value);

			if (this._store instanceof LRUCache && this._store.has(key)) {
				this._suppressDispose = true;

				try {
					this._store.delete(key);
				} finally {
					this._suppressDispose = false;
				}
			}

			return;
		}

		this._pinned?.delete(key);

		if (this._store instanceof LRUCache) {
			this._store.set(key, value, { noDisposeOnSet: true });
			return;
		}

		this._store.set(key, value);
	}

	/**
	 * Schedules one coarse stale-entry sweep without strongly retaining this store.
	 *
	 * @param ttl The interval between stale-entry sweeps.
	 *
	 * @internal
	 */
	private _scheduleSweep(ttl: number): void {
		const store = new WeakRef(this);
		const timer = setInterval(() => {
			const retained = store.deref();

			if (retained?._store && "purgeStale" in retained._store) {
				retained._store.purgeStale();
			} else if (!retained) {
				clearInterval(timer);
			}
		}, ttl);

		timer.unref();
	}
}
