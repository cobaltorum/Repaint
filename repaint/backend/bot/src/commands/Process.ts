import { ResponseRenderResult } from "@repaint/responses";
import { GuildMessage } from "@repaint/discord-core";
import { EmbedBuilder } from "@discordjs/builders";
import ms from "ms";
import { automod, client } from "@root/Runtime.js";
import { inflect } from "@lib/Utils.js";
import { Args } from "@handlers/Arguments.js";
import { Command } from "@handlers/Commands.js";

/**
 * Formats bytes into megabytes with two decimal places.
 *
 * @param bytes The number of bytes to format.
 * @returns The formatted number of megabytes.
 */
function formatMegabytes(bytes: number): string {
	return (bytes / 1024 ** 2).toFixed(2);
}

export default class Process extends Command {
	public constructor() {
		super({
			name: "process",
			examples: ["", "--automod"],
			defaultAliases: ["stats"],
			description: "Get information about the current process.",
			isDeveloper: true,
			flags: [{ keys: ["automod", "a"], parseValue: false }]
		});
	}

	public async executeMessage(
		_message: GuildMessage,
		args: Args
	): Promise<ResponseRenderResult> {
		const processUptime = Math.round(process.uptime() * 1000);
		const processUptimeStr = ms(processUptime, { long: true });

		const memoryUsage = process.memoryUsage();

		const rss = formatMegabytes(memoryUsage.rss);
		const heapUsed = formatMegabytes(memoryUsage.heapUsed);
		const heapTotal = formatMegabytes(memoryUsage.heapTotal);
		const external = formatMegabytes(memoryUsage.external);
		const arrayBuffers = formatMegabytes(memoryUsage.arrayBuffers);

		const automodOnly = args.hasFlag("automod", "a");
		const automodStats = await automod.stats().catch(() => null);

		const embed = new EmbedBuilder()
			.setAuthor({
				name: client.user.username,
				iconURL: client.user.displayAvatarURL()
			})
			.setFields([
				{ name: "Node.js Version", value: process.version, inline: true },
				{ name: "Heartbeat", value: `${client.ping}ms`, inline: true },
				{ name: "Process Uptime", value: processUptimeStr, inline: true },
				{
					name: "Process Memory",
					value: `${heapUsed} MB Heap Used / ${heapTotal} MB Heap Total / ${rss} MB RSS / ${external} MB External / ${arrayBuffers} MB Buffers`,
					inline: true
				},
				{
					name: "Cached Entities",
					value: `${client.state.users.size} ${inflect(client.state.users.size, "User")} / ${client.state.channels.size} ${inflect(client.state.channels.size, "Channel")} / ${client.state.members.size} ${inflect(client.state.members.size, "Member")} / ${client.state.roles.size} ${inflect(client.state.roles.size, "Role")} / ${client.state.guilds.size} ${inflect(client.state.guilds.size, "Guild")} / ${client.state.messages.size} ${inflect(client.state.messages.size, "Message")}`,
					inline: true
				},
				{
					name: "Event Handlers",
					value: String(client.pendingListenerCount),
					inline: true
				}
			])
			.setFooter({ text: `Client ID: ${client.user.id}` })
			.setTimestamp()
			.toJSON();

		const automodEmbed = new EmbedBuilder()
			.setAuthor({
				name: `${client.user.username} - Automod`,
				iconURL: client.user.displayAvatarURL()
			})
			.setFooter({ text: `Client ID: ${client.user.id}` })
			.setTimestamp();

		if (automodStats) {
			const queuedOperations = automodStats.queueLengths.reduce(
				(total, length) => total + length,
				0
			);

			const queueCapacity = automodStats.queueCapacity * automodStats.workerCount;

			automodEmbed.setFields([
				{
					name: "Traffic",
					value: `${automodStats.inspectedMessages.toLocaleString()} ${inflect(automodStats.inspectedMessages, "Message")} Inspected\n${automodStats.matchedRules.toLocaleString()} ${inflect(automodStats.matchedRules, "Match", "Matches")}\n${automodStats.failedInspections.toLocaleString()} Failed ${inflect(automodStats.failedInspections, "Inspection")}`,
					inline: true
				},
				{
					name: "Service",
					value: `${automodStats.workerCount.toLocaleString()} ${inflect(automodStats.workerCount, "Worker")}\n${automodStats.loadedGuilds.toLocaleString()} ${inflect(automodStats.loadedGuilds, "Guild")}`,
					inline: true
				},
				{
					name: "Queue",
					value: `${queuedOperations.toLocaleString()} / ${queueCapacity.toLocaleString()} Queued\n${automodStats.rejectedOperations.toLocaleString()} Rejected ${inflect(automodStats.rejectedOperations, "Operation")}`,
					inline: true
				}
			]);
		} else {
			automodEmbed.setDescription("The automod service is unavailable.");
		}

		return {
			status: "ready",
			type: "normal",
			body: {
				embeds: automodOnly ? [automodEmbed.toJSON()] : [embed, automodEmbed.toJSON()],
				allowed_mentions: { parse: [] }
			}
		};
	}
}
