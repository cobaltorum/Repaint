import { tierLimit, type TierId } from "@repaint/config/tiers";
import { Flag, Gavel, Lock, Scale, Zap } from "lucide-react";
import { isCommandEnabled } from "@repaint/config/commands";
import { FeatureRow, ModerationLink, PageHeader } from "@/components/settings/Layout";
import { punishmentCommands, switchCommands } from "@/lib/Commands";
import { useDraft } from "@/lib/Draft";
import { describeQueue } from "@/lib/Moderation";
import { findPage } from "@/lib/Pages";
import { BanRequests } from "@/pages/moderation/BanRequests";
import { Lockdown } from "@/pages/moderation/Lockdown";
import { MessageReports } from "@/pages/moderation/MessageReports";
import { Punishments } from "@/pages/moderation/Punishments";
import { QuickActions } from "@/pages/moderation/QuickActions";

/**
 * Moderation, or one of its subpages.
 */
export function ModerationPage({ path }: { readonly path: readonly string[] }) {
	if (path[0] === "punishments") return <Punishments />;
	if (path[0] === "reports") return <MessageReports />;
	if (path[0] === "bans") return <BanRequests />;
	if (path[0] === "quick") return <QuickActions />;
	if (path[0] === "lockdown") return <Lockdown />;

	return <ModerationHub />;
}

/**
 * A row for each moderation feature, with where it stands and a switch for the ones that turn off.
 */
function ModerationHub() {
	const { workspace, draft, update } = useDraft();
	const page = findPage("moderation");
	const channelName = (id: string | undefined) => {
		const channel = workspace.channels.find(entry => entry.id === id);

		return channel ? `#${channel.name}` : "a deleted channel";
	};
	const reviewStatus = (
		settings: {
			enabled: boolean;
			webhook: { channel_id: string } | null;
			reviewer_roles: string[];
		},
		noun: string
	) =>
		!settings.enabled
			? "Off"
			: !settings.webhook
				? `On, but ${noun} have nowhere to go: pick a review channel`
				: `${noun.charAt(0).toUpperCase() + noun.slice(1)} go to ${channelName(settings.webhook.channel_id)}${settings.reviewer_roles.length ? "" : ", and no role can review them yet"}`;
	const tier = workspace.tier as TierId;
	const reports = workspace.plan.records.open_message_reports;
	const reportLimit = tierLimit("open_message_reports", tier);
	const requests = workspace.plan.records.pending_ban_requests;
	const requestLimit = tierLimit("pending_ban_requests", tier);
	const quick = draft.quick_actions;
	const lockdown = draft.lockdown;
	const commands = punishmentCommands(workspace.commands);
	const commandsOn = commands.filter(command => isCommandEnabled(command.name, draft)).length;

	if (!page) return null;

	return (
		<>
			<PageHeader icon={page.icon} title={page.title} description={page.description} />

			<nav aria-label="Moderation" className="grid gap-2">
				<FeatureRow
					path="punishments"
					icon={Scale}
					title="Punishments"
					status={
						commandsOn
							? `${commandsOn === commands.length ? "All" : `${commandsOn} of ${commands.length}`} commands are on${draft.infractions.thresholds.length ? `, with ${draft.infractions.thresholds.length} escalation rule${draft.infractions.thresholds.length === 1 ? "" : "s"}` : ""}`
							: "Off: moderators can't use /warn, /mute, /ban and the rest"
					}
					enabled={commandsOn > 0}
					onEnabled={checked =>
						update(config => switchCommands(config, commands, checked))
					}
				/>
				<FeatureRow
					path="reports"
					icon={Flag}
					title="Message reports"
					status={
						reports >= reportLimit
							? "New reports are refused until open ones are reviewed"
							: reviewStatus(draft.message_reports, "reports")
					}
					queue={describeQueue(reports, reportLimit, "open")}
					queueShow="report"
					isFull={reports >= reportLimit}
					isWarning={
						reports >= reportLimit ||
						(draft.message_reports.enabled &&
							(!draft.message_reports.webhook ||
								!draft.message_reports.reviewer_roles.length))
					}
					enabled={draft.message_reports.enabled}
					onEnabled={checked =>
						update(config => void (config.message_reports.enabled = checked))
					}
				/>
				<FeatureRow
					path="bans"
					icon={Gavel}
					title="Ban requests"
					status={
						requests >= requestLimit
							? "New requests are refused until pending ones are reviewed"
							: reviewStatus(draft.ban_requests, "requests")
					}
					queue={describeQueue(requests, requestLimit, "pending")}
					queueShow="ban_request"
					isFull={requests >= requestLimit}
					isWarning={
						requests >= requestLimit ||
						(draft.ban_requests.enabled &&
							(!draft.ban_requests.webhook ||
								!draft.ban_requests.reviewer_roles.length))
					}
					enabled={draft.ban_requests.enabled}
					onEnabled={checked =>
						update(config => void (config.ban_requests.enabled = checked))
					}
				/>
				<FeatureRow
					path="quick"
					icon={Zap}
					title="Quick actions"
					status={
						quick.mutes.enabled || quick.purges.enabled
							? `${[
									quick.mutes.enabled && "Quick mute",
									quick.purges.enabled && "quick purge"
								]
									.filter(Boolean)
									.join(" and ")
									.replace(/^q/, "Q")} allowed`
							: "Off: neither quick mute nor quick purge is allowed"
					}
				/>
				<FeatureRow
					path="lockdown"
					icon={Lock}
					title="Lockdown"
					status={
						lockdown.lockdown_channels.length
							? `/lockdown locks ${lockdown.lockdown_channels.length} channel${lockdown.lockdown_channels.length === 1 ? "" : "s"}`
							: "/lock works, but /lockdown has no channels yet"
					}
				/>
			</nav>

			<div className="mt-5 ml-1 flex flex-wrap gap-x-7 gap-y-2">
				<ModerationLink page="queue">Review what waits in the Queue</ModerationLink>
				<ModerationLink page="audit">See every action in the audit log</ModerationLink>
			</div>
		</>
	);
}
