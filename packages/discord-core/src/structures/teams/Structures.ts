import type { Snowflake, TeamMemberMembershipState, TeamMemberRole } from "@discordjs/core";
import type { User } from "../users/index.js";

/**
 * A member of a Discord application team.
 */
export type TeamMember = {
	/**
	 * The team containing the member.
	 */
	teamId: Snowflake;

	/**
	 * The member's role on the team.
	 */
	role: TeamMemberRole;

	/**
	 * The user's membership state.
	 */
	membershipState: TeamMemberMembershipState;

	/**
	 * The user represented by the team member.
	 */
	user: User;
};

/**
 * A team that owns one or more Discord applications.
 */
export type Team = {
	/**
	 * The team ID.
	 */
	id: Snowflake;

	/**
	 * The team name.
	 */
	name: string;

	/**
	 * The team icon hash.
	 */
	icon: string | null;

	/**
	 * The user who owns the team.
	 */
	ownerUserId: Snowflake;

	/**
	 * The team's members.
	 */
	members: TeamMember[];

	/**
	 * The timestamp encoded in the team ID.
	 */
	createdTimestamp: number;

	/**
	 * The date encoded in the team ID.
	 */
	createdAt: Date;
};
