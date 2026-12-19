import type { APITeam, APITeamMember } from "@discordjs/core";
import { DiscordSnowflake } from "@sapphire/snowflake";
import type Client from "../../Client.js";
import type { Team, TeamMember } from "./Structures.js";

/**
 * Transforms a Discord application team.
 *
 * @param client The client that owns the team.
 * @param data The raw application team.
 * @returns The normalized application team.
 */
export function transformTeam(client: Client, data: APITeam): Team {
	const createdTimestamp = DiscordSnowflake.timestampFrom(data.id);

	return {
		id: data.id,
		name: data.name,
		icon: data.icon,
		ownerUserId: data.owner_user_id,
		members: data.members.map(member => transformTeamMember(client, member)),
		createdTimestamp,
		createdAt: new Date(createdTimestamp)
	};
}

/**
 * Transforms a Discord application team member.
 *
 * @param client The client that owns the team member.
 * @param data The raw team member.
 * @returns The normalized team member.
 */
export function transformTeamMember(client: Client, data: APITeamMember): TeamMember {
	return {
		teamId: data.team_id,
		role: data.role,
		membershipState: data.membership_state,
		user: client.state.users.upsert(data.user.id, data.user)
	};
}
