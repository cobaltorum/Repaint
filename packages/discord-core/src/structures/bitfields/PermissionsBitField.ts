import { PermissionFlagsBits } from "@discordjs/core";
import { BitField, combineBitFieldFlags, type BitFieldResolvable } from "./BitField.js";

/**
 * A Discord permission flag name.
 */
type PermissionFlags = keyof typeof PermissionFlagsBits;

/**
 * A bit field containing Discord permission flags.
 */
export class PermissionsBitField extends BitField<PermissionFlags> {
	/**
	 * Bit field representing all permissions.
	 */
	public static readonly All = combineBitFieldFlags(PermissionFlagsBits);

	/**
	 * Bit field representing the default permissions for users.
	 */
	public static readonly Default = 104_324_673n;

	/**
	 * Bit field representing the permissions required for a Stage Moderator.
	 */
	public static readonly StageModerator =
		PermissionFlagsBits.ManageChannels |
		PermissionFlagsBits.MuteMembers |
		PermissionFlagsBits.MoveMembers;

	/**
	 * Constructs a new PermissionsBitField.
	 *
	 * @param bits Initial permission(s) to set.
	 * @returns A new PermissionsBitField instance with the specified permissions set.
	 */
	public constructor(bits?: BitFieldResolvable<PermissionFlags>) {
		super(PermissionFlagsBits, bits);
	}

	/**
	 * Returns `true` if any of the given permissions are set.
	 * Administrators implicitly pass all permission checks.
	 *
	 * @param permission The permission(s) to check for.
	 * @param checkAdmin Whether to consider administrators as having all permissions. Defaults to `true`.
	 * @returns `true` if any of the given permissions are set, or if the administrator override is enabled and the administrator permission is set. Otherwise, returns `false`.
	 */
	public override any(
		permission: BitFieldResolvable<PermissionFlags>,
		checkAdmin = true
	): boolean {
		return (
			(checkAdmin && super.has(PermissionFlagsBits.Administrator)) || super.any(permission)
		);
	}

	/**
	 * Returns `true` if all of the given permissions are set.
	 * Administrators implicitly pass all permission checks.
	 *
	 * @param permission The permission(s) to check for.
	 * @param checkAdmin Whether to consider administrators as having all permissions. Defaults to `true`.
	 * @returns `true` if all of the given permissions are set, or if the administrator override is enabled and the administrator permission is set. Otherwise, returns `false`.
	 */
	public override has(
		permission: BitFieldResolvable<PermissionFlags>,
		checkAdmin = true
	): boolean {
		return (
			(checkAdmin && super.has(PermissionFlagsBits.Administrator)) || super.has(permission)
		);
	}

	/**
	 * Returns an array of the permission names that are missing from the provided permissions.
	 * Administrators implicitly have all permissions, so this will return an empty array for administrators regardless of the input.
	 *
	 * @param bits The permissions to check for.
	 * @param checkAdmin Whether to consider administrators as having all permissions. Defaults to `true`.
	 * @returns An array of the permission names that are missing from the provided permissions. Will be empty if the administrator override is enabled and the administrator permission is set.
	 */
	public override missing(
		bits: BitFieldResolvable<PermissionFlags>,
		checkAdmin = true
	): PermissionFlags[] {
		return checkAdmin && this.has(PermissionFlagsBits.Administrator)
			? []
			: super.missing(bits);
	}

	/**
	 * Returns an array of the permission names that are set, without the admin override.
	 * (We intentionally bypass the checkAdmin override here — toArray shows raw bits.)
	 */
	public override toArray(): PermissionFlags[] {
		return super.toArray();
	}
}
