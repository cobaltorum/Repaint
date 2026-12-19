/**
 * A value whose every level is read-only, so the detection rules accept both plain objects and the
 * bot's frozen configuration.
 */
export type Immutable<Value> = Value extends (infer Item)[]
	? readonly Immutable<Item>[]
	: Value extends object
		? { readonly [Key in keyof Value]: Immutable<Value[Key]> }
		: Value;
