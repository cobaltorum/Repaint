/**
 * An object exposing a packed bit field value.
 */
export interface BitFieldLike {
	/**
	 * The packed bit field value.
	 */
	readonly bitField: bigint;
}

/**
 * Represents a value that can be resolved to a bit field.
 * This can be one of the following:
 * - A string corresponding to a flag name.
 * - A bigint or number representing the raw bit field value.
 * - An object with a `bitField` property containing the raw bit field value.
 * - An array of any of the above, which will be resolved and combined with a bitwise OR.
 * - A string containing a numeric value, which will be parsed as a bigint.
 */
export type BitFieldResolvable<Flags extends string> =
	| Flags
	| bigint
	| number
	| `${bigint}`
	| BitFieldLike
	| RecursiveReadonlyArray<Flags | BitFieldLike | bigint | number | `${bigint}`>;

/**
 * Represents a recursive array of items that can be used to resolve bit fields. This is used to allow for nested arrays of flags when resolving bit fields.
 */
interface RecursiveReadonlyArray<ItemType> extends ReadonlyArray<
	ItemType | RecursiveReadonlyArray<ItemType>
	// oxlint-disable-next-line typescript/no-empty-object-type
> {}

/**
 * Converts a numeric enum's named members to bigint flags.
 */
export function createBitFieldFlags<Flags extends string>(source: object): Record<Flags, bigint> {
	const flags = {} as Record<Flags, bigint>;
	const values = source as Record<string, unknown>;
	for (const key in values) {
		const value = values[key];
		if (typeof value === "number" && Number.isNaN(Number(key))) {
			flags[key as Flags] = BigInt(value);
		}
	}
	return flags;
}

/**
 * Combines every bigint value in a flag map.
 */
export function combineBitFieldFlags(source: Readonly<Record<string, bigint>>): bigint {
	let combined = 0n;
	for (const key in source) combined |= source[key]!;
	return combined;
}

/**
 * A base class for managing bit fields. Extend this class and provide your flags as the `flags` parameter in the constructor to create a specific bit field manager.
 */
export abstract class BitField<Flags extends string> {
	/**
	 * The packed bigint representing the combined bit field value.
	 */
	public bitField: bigint;

	/**
	 * Construct a new BitField structure.
	 *
	 * @param flags An object mapping flag names to their corresponding bigint values.
	 * @param bits An optional initial value to set for the bit field.
	 * @returns A new BitField structure.
	 */
	public constructor(
		protected readonly flags: Record<Flags, bigint>,
		bits: BitFieldResolvable<Flags> = 0n
	) {
		this.bitField = this.resolve(bits);
	}

	/**
	 * Checks whether any of the specified bits are set.
	 *
	 * @param bit The bits to check for.
	 * @returns `true` if any of the bits are set, `false` otherwise.
	 */
	public any(bit: BitFieldResolvable<Flags>): boolean {
		return (this.bitField & this.resolve(bit)) !== 0n;
	}

	/**
	 * Checks whether this bit field is exactly equal to bit.
	 *
	 * @param bit The bits to compare against.
	 * @returns `true` if this bit field is equal to bit, `false` otherwise.
	 */
	public equals(bit: BitFieldResolvable<Flags>): boolean {
		return this.bitField === this.resolve(bit);
	}

	/**
	 * Checks whether all of the specified bits are set.
	 *
	 * @param bit The bits to check for.
	 * @returns `true` if all of the bits are set, `false` otherwise.
	 */
	public has(bit: BitFieldResolvable<Flags>): boolean {
		const resolved = this.resolve(bit);
		return (this.bitField & resolved) === resolved;
	}

	/**
	 * Gets an array of the flag names that are missing from the provided bits.
	 *
	 * @param bits The bits to check for.
	 * @returns An array of the flag names that are missing from the provided bits.
	 */
	public missing(bits: BitFieldResolvable<Flags>): Flags[] {
		const missingBits = this.resolve(bits) & ~this.bitField;
		const missing: Flags[] = [];
		for (const key in this.flags) {
			if ((missingBits & this.flags[key]) === this.flags[key]) missing.push(key);
		}
		return missing;
	}

	/**
	 * Adds one or more bits. Mutates and returns `this`.
	 *
	 * @param bits The bits to add.
	 * @returns This bit field, after the bits have been added.
	 */
	public add(...bits: BitFieldResolvable<Flags>[]): this {
		for (const bit of bits) this.bitField |= this.resolve(bit);
		return this;
	}

	/**
	 * Removes one or more bits. Mutates and returns `this`.
	 *
	 * @param bits The bits to remove.
	 * @returns This bit field, after the bits have been removed.
	 */
	public remove(...bits: BitFieldResolvable<Flags>[]): this {
		for (const bit of bits) this.bitField &= ~this.resolve(bit);
		return this;
	}

	/**
	 * Serializes the bit field into an object mapping flag names to booleans indicating whether each flag is set.
	 */
	public serialize(): Record<Flags, boolean> {
		const serialized = {} as Record<Flags, boolean>;
		for (const key in this.flags) serialized[key] = this.has(key);
		return serialized;
	}

	/**
	 * Returns an array of the flag names that are currently set.
	 */
	public toArray(): Flags[] {
		const values: Flags[] = [];
		for (const key in this.flags) {
			const flag = this.flags[key];
			if ((this.bitField & flag) === flag) values.push(key);
		}
		return values;
	}

	/**
	 * Returns the bitfield as a decimal string (safe for JSON / BigInt serialization).
	 */
	public toJSON(): string {
		return this.bitField.toString();
	}

	/**
	 * Returns the raw bigint value represented by this bit field.
	 *
	 * @returns The raw bit field value.
	 */
	public valueOf(): bigint {
		return this.bitField;
	}

	/**
	 * Returns an iterator of the flag names that are currently set. This allows for iterating over the instance directly (e.g. `for (const flag of myBitField)`) to get the set flags.
	 */
	public *[Symbol.iterator](): Iterator<Flags> {
		for (const key in this.flags) {
			const flag = this.flags[key];
			if ((this.bitField & flag) === flag) yield key;
		}
	}

	/**
	 * Resolves any `BitFieldResolvable` into a raw `bigint`.
	 *
	 * @param bit The value to resolve.
	 * @throws If the value cannot be resolved.
	 * @returns The resolved bigint value.
	 */
	public resolve(bit: BitFieldResolvable<Flags>): bigint {
		if (typeof bit === "bigint") return bit;
		if (typeof bit === "number") return BigInt(bit);

		// Duck-type instead of instanceof so cross-realm BitField instances work
		if (typeof bit === "object" && bit !== null && "bitField" in bit) return bit.bitField;

		if (Array.isArray(bit)) {
			let resolved = 0n;
			for (const value of bit) resolved |= this.resolve(value);
			return resolved;
		}

		if (typeof bit === "string") {
			if (bit in this.flags) return this.flags[bit as Flags];
			if (/^-?\d+$/.test(bit)) return BigInt(bit);
		}

		throw new Error(`Cannot resolve bit field value: ${JSON.stringify(bit)}`);
	}
}
