import type Client from "../Client.js";

/** The owning client retained by compact transformed structures. */
const StructureClient = Symbol("structureClient");

/** Sparse values whose public properties are supplied by a shared prototype. */
const StructureData = Symbol("structureData");

/** Public data fields serialized by a compact structure prototype. */
const StructureFields = Symbol("structureFields");

/** Dedicated own-storage symbols managed by a compact structure prototype. */
const StructureStorageKeys = Symbol("structureStorageKeys");

/** Type-only marker that distinguishes Client structures from other JSON values. */
declare const SerializableStructureBrand: unique symbol;

/** Internal storage shared by compact transformed structures. */
type CompactStructure = {
	[StructureClient]: Client;
	[StructureData]?: Record<PropertyKey, unknown>;
};

/** A transformed structure with an explicit public-data representation. */
export interface SerializableStructure {
	/** Identifies transformed Client structures to the type system. */
	readonly [SerializableStructureBrand]: true;

	/**
	 * Returns the structure's public non-method fields.
	 *
	 * @returns A serializable view of this structure.
	 */
	toJSON(): SerializedStructure<this>;
}

/** A structure's deeply serialized, JSON-safe public fields. */
export type SerializedStructure<Structure> = Structure extends unknown
	? SerializedObject<Omit<Structure, keyof SerializableStructure>>
	: never;

/** A deeply serialized object with methods removed. */
export type SerializedObject<Value extends object> = {
	[
		Key in keyof Value as Value[Key] extends (...arguments_: never[]) => unknown ? never : Key
	]: Serialized<Value[Key]>;
};

/** The JSON-safe representation of a Client value. */
export type Serialized<Value> = Value extends Date
	? string
	: Value extends bigint
		? string
		: Value extends Map<infer Key, infer Entry>
			? [Serialized<Key>, Serialized<Entry>][]
			: Value extends Set<infer Entry>
				? Serialized<Entry>[]
				: Value extends readonly (infer Entry)[]
					? Serialized<Entry>[]
					: Value extends SerializableStructure
						? SerializedStructure<Value>
						: Value extends { toJSON(): infer JSONValue }
							? Serialized<JSONValue>
							: Value extends (...arguments_: never[]) => unknown
								? never
								: Value extends object
									? SerializedObject<Value>
									: Value;

/**
 * Creates a transformed structure backed by a shared prototype.
 *
 * @remarks Public fields with prototype setters are stored sparsely. Other
 * fields become ordinary own properties. The owning client is retained under
 * a non-enumerable symbol so shared helpers do not need per-instance closures.
 *
 * @param prototype The shared behavior and compact-field prototype.
 * @param client The client that owns the structure.
 * @param fields The initial public field values.
 * @returns A compact transformed structure.
 */
export function createStructure<Structure extends object>(
	prototype: object,
	client: Client,
	fields: Structure
): Structure {
	const structure = Object.create(prototype) as Structure & CompactStructure;

	Object.defineProperty(structure, StructureClient, {
		configurable: true,
		value: client
	});
	Object.assign(structure, fields);

	return structure;
}

/**
 * Gets the client retained by a compact transformed structure.
 *
 * @param structure The structure whose client should be returned.
 * @returns The client that owns the structure.
 */
export function getStructureClient(structure: object): Client {
	return (structure as CompactStructure)[StructureClient];
}

/**
 * Defines a computed property on a shared structure prototype.
 *
 * @param prototype The shared structure prototype.
 * @param key The public property name.
 * @param getter Computes the property from the structure instance.
 */
export function defineComputedProperty<Structure extends object, Key extends keyof Structure>(
	prototype: object,
	key: Key,
	getter: (this: Structure) => Structure[Key]
): void {
	Object.defineProperty(prototype, key, {
		configurable: true,
		enumerable: true,
		get: getter
	});
}

/**
 * Adds JSON serialization for a compact structure's public data fields.
 *
 * @param prototype The shared structure prototype.
 * @param fields The public non-method fields included in serialization.
 */
export function defineStructureSerialization<Structure extends object>(
	prototype: object,
	fields: readonly (keyof Structure)[]
): void {
	Object.defineProperty(prototype, StructureFields, { value: fields });
	Object.defineProperty(prototype, "toJSON", {
		configurable: true,
		value(this: Structure): SerializedStructure<Structure> {
			const serialized: Partial<Record<keyof Structure, unknown>> = {};

			for (const field of fields) {
				const value = this[field];
				if (value !== undefined) serialized[field] = serializeValue(value);
			}
			return serialized as unknown as SerializedStructure<Structure>;
		}
	});
}

/**
 * Recreates a compact structure from its serialized public fields.
 *
 * @remarks Computed fields are ignored and restored through the shared
 * prototype. The reviver is responsible for reconstructing values such as
 * nested structures, dates, maps, and bitfields.
 *
 * @param prototype The shared behavior and compact-field prototype.
 * @param client The client that will own the restored structure.
 * @param data The serialized structure data.
 * @param revive Restores an individual stored field.
 * @returns The restored compact structure.
 * @internal
 */
export function createStructureFromJSON<Structure extends object>(
	prototype: object,
	client: Client,
	data: object,
	revive: (field: keyof Structure, value: unknown) => unknown = (_field, value) => value
): Structure {
	const fields = Reflect.get(prototype, StructureFields) as readonly (keyof Structure)[];
	const restored: Partial<Record<keyof Structure, unknown>> = {};

	for (const field of fields) {
		if (!Object.hasOwn(data, field)) continue;

		const descriptor = getPropertyDescriptor(prototype, field);
		if (descriptor?.get && !descriptor.set) continue;

		restored[field] = revive(field, Reflect.get(data, field));
	}

	return createStructure(prototype, client, restored as Structure);
}

/**
 * Resolves parsed structure data from an object or JSON string.
 *
 * @param data The parsed data or JSON string to resolve.
 * @returns The parsed structure data.
 * @throws If the supplied JSON does not contain an object.
 * @internal
 */
export function parseStructureJSON<Value extends object>(data: Value | string): Value {
	const parsed: unknown = typeof data === "string" ? JSON.parse(data) : data;

	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new TypeError("Serialized Client structures must be JSON objects.");
	}

	return parsed as Value;
}

/**
 * Converts a transformed value into data that can be stored as JSON.
 *
 * @param value The value to serialize.
 * @returns The JSON-safe representation of the value.
 */
function serializeValue<Value>(value: Value): Serialized<Value> {
	if (value instanceof Date) return value.toISOString() as Serialized<Value>;
	if (typeof value === "bigint") return value.toString() as Serialized<Value>;

	if (value instanceof Map) {
		return Array.from(value, ([key, entry]) => [
			serializeValue(key),
			serializeValue(entry)
		]) as Serialized<Value>;
	}

	if (value instanceof Set) {
		return Array.from(value, entry => serializeValue(entry)) as Serialized<Value>;
	}

	if (Array.isArray(value)) {
		return value.map(entry => serializeValue(entry)) as Serialized<Value>;
	}

	if (typeof value !== "object" || value === null) return value as Serialized<Value>;

	const serializable = value as { toJSON?: () => unknown };
	if (typeof serializable.toJSON === "function") {
		return serializeValue(serializable.toJSON()) as Serialized<Value>;
	}

	const serialized: Record<PropertyKey, unknown> = {};

	for (const key of Reflect.ownKeys(value)) {
		if (typeof key === "symbol") continue;

		const entry = (value as Record<PropertyKey, unknown>)[key];
		if (entry === undefined || typeof entry === "function") continue;
		serialized[key] = serializeValue(entry);
	}

	return serialized as Serialized<Value>;
}

/**
 * Defines a sparsely stored property with a constant default value.
 *
 * @param prototype The shared structure prototype.
 * @param key The public property name.
 * @param fallback The value represented by an absent sparse entry.
 * @param isDefault Determines whether an assigned value can be omitted.
 */
export function defineCompactProperty<Value>(
	prototype: object,
	key: PropertyKey,
	fallback: Value,
	isDefault: (value: Value) => boolean = value => Object.is(value, fallback)
): void {
	Object.defineProperty(prototype, key, {
		configurable: true,
		enumerable: true,
		get(this: CompactStructure): Value {
			const data = this[StructureData];
			return data && Object.hasOwn(data, key) ? (data[key] as Value) : fallback;
		},
		set(this: CompactStructure, value: Value): void {
			setCompactValue(this, key, value, isDefault(value));
		}
	});
}

/**
 * Defines a sparsely stored property whose default is allocated on first read.
 *
 * @remarks Assigning a default value does not retain it. The first read creates
 * and retains a stable value, which preserves mutable collection identity while
 * avoiding allocations for fields that are never used.
 *
 * @param prototype The shared structure prototype.
 * @param key The public property name.
 * @param createDefault Creates the property's default value.
 * @param isDefault Determines whether an assigned value can be omitted.
 */
export function defineLazyCompactProperty<Value>(
	prototype: object,
	key: PropertyKey,
	createDefault: () => Value,
	isDefault: (value: Value) => boolean
): void {
	Object.defineProperty(prototype, key, {
		configurable: true,
		enumerable: true,
		get(this: CompactStructure): Value {
			const data = (this[StructureData] ??= Object.create(null) as Record<
				PropertyKey,
				unknown
			>);
			if (!Object.hasOwn(data, key)) data[key] = createDefault();
			return data[key] as Value;
		},
		set(this: CompactStructure, value: Value): void {
			setCompactValue(this, key, value, isDefault(value));
		}
	});
}

/**
 * Defines a sparse property whose retained representation differs from its
 * public value.
 *
 * @param prototype The shared structure prototype.
 * @param key The public property name.
 * @param fallback The value returned when no representation is retained.
 * @param encode Converts an assigned public value to compact storage.
 * @param decode Converts compact storage back to the public value.
 * @param isDefault Determines whether an assigned value can be omitted.
 */
export function defineTransformedCompactProperty<Value, Stored>(
	prototype: object,
	key: PropertyKey,
	fallback: Value,
	encode: (value: Value) => Stored,
	decode: (value: Stored) => Value,
	isDefault: (value: Value) => boolean
): void {
	Object.defineProperty(prototype, key, {
		configurable: true,
		enumerable: true,
		get(this: CompactStructure): Value {
			const data = this[StructureData];
			return data && Object.hasOwn(data, key) ? decode(data[key] as Stored) : fallback;
		},
		set(this: CompactStructure, value: Value): void {
			setCompactValue(this, key, encode(value), isDefault(value));
		}
	});
}

/**
 * Defines a transformed property backed by one non-enumerable own slot.
 *
 * @remarks This is more compact than allocating a sparse backing record for a
 * value present on nearly every instance.
 *
 * @param prototype The shared structure prototype.
 * @param key The public property name.
 * @param storageKey The symbol used for retained storage.
 * @param fallback The value returned when the slot is absent.
 * @param encode Converts an assigned public value to compact storage.
 * @param decode Converts compact storage back to the public value.
 * @param isDefault Determines whether an assigned value can be omitted.
 */
export function defineTransformedProperty<Value, Stored>(
	prototype: object,
	key: PropertyKey,
	storageKey: symbol,
	fallback: Value,
	encode: (value: Value) => Stored,
	decode: (value: Stored) => Value,
	isDefault: (value: Value) => boolean
): void {
	const inheritedKeys = Reflect.get(prototype, StructureStorageKeys) as
		readonly symbol[] | undefined;
	Object.defineProperty(prototype, StructureStorageKeys, {
		configurable: true,
		value: [...(inheritedKeys ?? []), storageKey]
	});
	Object.defineProperty(prototype, key, {
		configurable: true,
		enumerable: true,
		get(this: Record<PropertyKey, unknown>): Value {
			return Object.hasOwn(this, storageKey)
				? decode(this[storageKey] as Stored)
				: fallback;
		},
		set(this: Record<PropertyKey, unknown>, value: Value): void {
			if (isDefault(value)) {
				Reflect.deleteProperty(this, storageKey);
				return;
			}

			Object.defineProperty(this, storageKey, {
				configurable: true,
				writable: true,
				value: encode(value)
			});
		}
	});
}

/**
 * Replaces a transformed structure's complete state while preserving identity.
 *
 * @remarks Unlike partial patching, complete replacement removes fields and
 * sparse values absent from the replacement. This prevents old non-default
 * values from surviving a later complete payload that restores defaults.
 *
 * @param structure The retained structure to replace.
 * @param replacement The freshly transformed complete structure.
 * @returns The replaced structure.
 */
export function replaceStructure<Structure extends object>(
	structure: Structure,
	replacement: Readonly<Structure>
): Structure {
	const target = structure as Structure & CompactStructure;
	const source = replacement as Structure & CompactStructure;
	const sourceKeys = new Set<PropertyKey>(Reflect.ownKeys(source));
	const targetPrototype = Object.getPrototypeOf(target) as Record<PropertyKey, unknown> | null;
	const managedFields = (targetPrototype?.[StructureFields] ?? []) as readonly PropertyKey[];
	const storageKeys = (targetPrototype?.[StructureStorageKeys] ?? []) as readonly symbol[];

	Object.setPrototypeOf(target, Object.getPrototypeOf(source));

	if (!sourceKeys.has(StructureData)) Reflect.deleteProperty(target, StructureData);

	for (const key of storageKeys) {
		if (!sourceKeys.has(key)) Reflect.deleteProperty(target, key);
	}

	for (const field of managedFields) {
		if (Object.hasOwn(target, field) && !sourceKeys.has(field)) {
			Reflect.deleteProperty(target, field);
		}
	}

	for (const key of sourceKeys) {
		if (key === StructureClient) continue;
		const descriptor = Object.getOwnPropertyDescriptor(source, key);
		if (descriptor) Object.defineProperty(target, key, descriptor);
	}

	return structure;
}

/**
 * Creates an isolated clone of a transformed structure.
 *
 * @remarks The clone retains prototypes, property descriptors, symbol keys,
 * shared references, and cycles. Dates, regular expressions, maps, sets,
 * array buffers, and typed-array views receive independent backing state.
 * Functions are retained by reference.
 * @param structure The structure to clone.
 * @returns The cloned structure.
 */
export function cloneStructure<Structure>(structure: Structure): Structure {
	return cloneValue(structure, new WeakMap()) as Structure;
}

/**
 * Applies a partial transformed structure while preserving the target's
 * identity.
 *
 * @remarks Only own properties present on the patch are applied. This makes an
 * absent property mean "unchanged", while a present property whose value is
 * `undefined` can intentionally clear an optional field. Values are assigned
 * without cloning because structure transformers already return normalized,
 * owned collections and may intentionally reference other retained structures.
 * @param structure The retained structure to patch.
 * @param patch The transformed fields to apply.
 * @returns The patched structure.
 */
export function patchStructure<Structure extends object>(
	structure: Structure,
	patch: Readonly<Partial<Structure>>
): Structure {
	for (const key of Reflect.ownKeys(patch)) {
		const descriptor = Object.getOwnPropertyDescriptor(patch, key);
		if (!descriptor) continue;
		const inherited = getInheritedPropertyDescriptor(structure, key);

		if ("value" in descriptor && inherited?.set) {
			Reflect.set(structure, key, descriptor.value);
			continue;
		}

		Object.defineProperty(structure, key, descriptor);
	}

	return structure;
}

/**
 * Stores or clears one sparse structure value.
 *
 * @param structure The compact structure being updated.
 * @param key The sparse field name.
 * @param value The value being assigned.
 * @param clear Whether the value is represented by the field's default.
 */
function setCompactValue<Value>(
	structure: CompactStructure,
	key: PropertyKey,
	value: Value,
	clear: boolean
): void {
	if (!clear) {
		(structure[StructureData] ??= Object.create(null) as Record<PropertyKey, unknown>)[key] =
			value;
		return;
	}

	const data = structure[StructureData];
	if (!data) return;

	Reflect.deleteProperty(data, key);
	if (Reflect.ownKeys(data).length === 0) Reflect.deleteProperty(structure, StructureData);
}

/**
 * Finds a property descriptor inherited by a structure.
 *
 * @param structure The structure whose prototype chain should be inspected.
 * @param key The property name to locate.
 * @returns The inherited descriptor, when one exists.
 */
function getInheritedPropertyDescriptor(
	structure: object,
	key: PropertyKey
): PropertyDescriptor | undefined {
	return getPropertyDescriptor(Object.getPrototypeOf(structure) as object | null, key);
}

/**
 * Finds a property descriptor on an object or its prototype chain.
 *
 * @param target The first object to inspect.
 * @param key The property name to locate.
 * @returns The matching descriptor, when one exists.
 */
function getPropertyDescriptor(
	target: object | null,
	key: PropertyKey
): PropertyDescriptor | undefined {
	let prototype = target;

	while (prototype) {
		const descriptor = Object.getOwnPropertyDescriptor(prototype, key);
		if (descriptor) return descriptor;
		prototype = Object.getPrototypeOf(prototype) as object | null;
	}

	return undefined;
}

/**
 * Clones one value while preserving repeated and cyclic references.
 *
 * @param value The value to clone.
 * @param seen Previously cloned object references.
 * @returns The cloned value.
 */
function cloneValue(value: unknown, seen: WeakMap<object, unknown>): unknown {
	if (typeof value !== "object" || value === null) return value;

	const existing = seen.get(value);
	if (existing !== undefined) return existing;

	if (value instanceof Date) {
		const clone = new Date(value.getTime());
		seen.set(value, clone);
		cloneProperties(value, clone, seen);
		return clone;
	}

	if (value instanceof RegExp) {
		const clone = new RegExp(value.source, value.flags);
		clone.lastIndex = value.lastIndex;
		seen.set(value, clone);
		cloneProperties(value, clone, seen);
		return clone;
	}

	if (value instanceof Map) {
		const clone = new Map();
		seen.set(value, clone);
		for (const [key, entry] of value)
			clone.set(cloneValue(key, seen), cloneValue(entry, seen));
		cloneProperties(value, clone, seen);
		return clone;
	}

	if (value instanceof Set) {
		const clone = new Set();
		seen.set(value, clone);
		for (const entry of value) clone.add(cloneValue(entry, seen));
		cloneProperties(value, clone, seen);
		return clone;
	}

	if (value instanceof ArrayBuffer) {
		const clone = value.slice(0);
		seen.set(value, clone);
		cloneProperties(value, clone, seen);
		return clone;
	}

	if (ArrayBuffer.isView(value)) return cloneArrayBufferView(value, seen);

	const clone = Array.isArray(value)
		? createSparseArray(value.length)
		: Object.create(Object.getPrototypeOf(value));

	seen.set(value, clone);
	cloneProperties(value, clone, seen, Array.isArray(value) ? isArrayLength : undefined);
	return clone;
}

/**
 * Creates a sparse array with a retained length.
 *
 * @param length The array length.
 * @returns The sparse array.
 */
function createSparseArray(length: number): unknown[] {
	const array: unknown[] = [];
	array.length = length;
	return array;
}

/**
 * Clones a typed-array or data-view instance.
 *
 * @param value The view to clone.
 * @param seen Previously cloned object references.
 * @returns The cloned view.
 */
function cloneArrayBufferView(
	value: ArrayBufferView,
	seen: WeakMap<object, unknown>
): ArrayBufferView {
	const buffer = cloneValue(value.buffer, seen) as ArrayBufferLike;
	const clone =
		value instanceof DataView
			? new DataView(buffer, value.byteOffset, value.byteLength)
			: cloneTypedArray(value, buffer);

	seen.set(value, clone);
	cloneProperties(value, clone, seen, isTypedArrayIndex);
	return clone;
}

/**
 * Recreates a typed array over a cloned backing buffer.
 *
 * @param value The typed array to recreate.
 * @param buffer The cloned backing buffer.
 * @returns The recreated typed array.
 */
function cloneTypedArray(value: ArrayBufferView, buffer: ArrayBufferLike): ArrayBufferView {
	const typedArray = value as ArrayBufferView & Readonly<{ length: number }>;
	const Constructor = Object.getPrototypeOf(typedArray).constructor as TypedArrayConstructor;
	return new Constructor(buffer, typedArray.byteOffset, typedArray.length);
}

/**
 * Copies own property descriptors onto a cloned object.
 *
 * @param source The object being cloned.
 * @param target The clone receiving the descriptors.
 * @param seen Previously cloned object references.
 * @param skip Determines which properties should not be copied.
 */
function cloneProperties(
	source: object,
	target: object,
	seen: WeakMap<object, unknown>,
	skip: (key: PropertyKey) => boolean = () => false
): void {
	for (const key of Reflect.ownKeys(source)) {
		if (skip(key)) continue;

		const descriptor = Object.getOwnPropertyDescriptor(source, key);
		if (!descriptor) continue;
		if ("value" in descriptor && key !== StructureClient) {
			descriptor.value = cloneValue(descriptor.value, seen);
		}
		Object.defineProperty(target, key, descriptor);
	}
}

/**
 * Determines whether a property key is an array's managed length property.
 *
 * @param key The property key.
 * @returns Whether the key is `length`.
 */
function isArrayLength(key: PropertyKey): boolean {
	return key === "length";
}

/**
 * Determines whether a property key is a typed-array index.
 *
 * @param key The property key.
 * @returns Whether the key is a non-negative integer index.
 */
function isTypedArrayIndex(key: PropertyKey): boolean {
	if (typeof key !== "string") return false;
	const index = Number(key);
	return Number.isInteger(index) && index >= 0 && String(index) === key;
}

/**
 * The constructor shape shared by typed-array implementations.
 */
interface TypedArrayConstructor {
	/**
	 * Creates a typed-array view over an existing buffer.
	 *
	 * @param buffer The backing buffer.
	 * @param byteOffset The byte offset into the buffer.
	 * @param length The number of typed elements.
	 * @returns The typed-array view.
	 */
	new (
		buffer: ArrayBufferLike,
		byteOffset: number,
		length: number
	): ArrayBufferView & Readonly<{ length: number }>;
}
