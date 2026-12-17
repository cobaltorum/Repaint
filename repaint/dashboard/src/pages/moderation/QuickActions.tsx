import type { QuickActionChannelScope, QuickActionConfig } from "@repaint/config";
import { TIERS, tierLimit, type TierId } from "@repaint/config/tiers";
import type { ReactNode } from "react";
import { Reveal } from "@/components/message-editor/Parts";
import { CountInput } from "@/components/settings/Inputs";
import { MaximumLogChannels } from "@repaint/config/logging";
import { EntityPicker, POSTABLE } from "@/components/settings/Pickers";
import { SettingBox, SettingSection, SubpageHeader } from "@/components/settings/Layout";
import { Switch } from "@/components/ui/Switch";
import { useDraft } from "@/lib/Draft";
import { pendingWebhook } from "@/lib/Logging";
import { Labeled } from "./Shared";

type Kind = "mutes" | "purges";

/**
 * Moderation › Quick actions: moderators set up reactions that mute a message's author or purge
 * recent messages.
 */
export function QuickActions() {
	const { workspace, draft, update } = useDraft();
	const settings = draft.quick_actions;
	const limit = tierLimit("quick_actions_per_member", workspace.tier as TierId);
	const higher = TIERS.find(entry => tierLimit("quick_actions_per_member", entry.id) > limit);
	const change = (edit: (actions: QuickActionConfig) => void) =>
		update(config => edit(config.quick_actions));

	return (
		<>
			<SubpageHeader title="Quick actions">
				<p className="text-[17px] text-muted-foreground">
					Moderators set up their own reactions that mute a message's author or purge
					recent messages. Choose who can, and where.
				</p>
			</SubpageHeader>

			<SettingSection>
				<SettingBox
					title="Quick actions per moderator"
					description={`How many of each kind one moderator can set up. Your plan allows up to ${limit}${higher ? `, and ${higher.name} up to ${tierLimit("quick_actions_per_member", higher.id)}` : ""}.`}
					control={
						<CountInput
							label="Quick actions per moderator"
							value={settings.max_actions_per_user}
							maximum={Math.min(limit, 100)}
							onChange={value =>
								change(
									actions => void (actions.max_actions_per_user = value)
								)
							}
						/>
					}
				/>
			</SettingSection>

			<ActionCard
				kind="mutes"
				title="Quick mute"
				description="Times out a message's author, and can purge their recent messages too."
				limitTitle="Largest purge with a mute"
				limitDescription="How many of the author's messages a quick mute can delete. 0 deletes none."
				limitMinimum={0}
				limit={settings.mutes.purge_limit}
				onLimit={value => change(actions => void (actions.mutes.purge_limit = value))}
				change={change}
				extra={
					<div className="flex items-center gap-5">
						<span className="grid flex-1 gap-0.5">
							<span className="text-[15.5px] font-semibold">
								Add purged messages as evidence
							</span>
							<span className="text-[14.5px] text-muted-foreground">
								Adds the purge's transcript link to the mute's evidence.
							</span>
						</span>
						<Switch
							checked={settings.mutes.purge_evidence}
							aria-label="Add purged messages as evidence"
							onCheckedChange={checked =>
								change(
									actions =>
										void (actions.mutes.purge_evidence = checked)
								)
							}
						/>
					</div>
				}
			/>
			<ActionCard
				kind="purges"
				title="Quick purge"
				description="Deletes recent messages in the channel."
				limitTitle="Largest purge"
				limitDescription="How many messages one quick purge can delete."
				limitMinimum={1}
				limit={settings.purges.maximum}
				onLimit={value => change(actions => void (actions.purges.maximum = value))}
				change={change}
			/>
		</>
	);
}

function ActionCard({
	kind,
	title,
	description,
	limitTitle,
	limitDescription,
	limitMinimum,
	limit,
	onLimit,
	change,
	extra
}: {
	readonly kind: Kind;
	readonly title: string;
	readonly description: ReactNode;
	readonly limitTitle: string;
	readonly limitDescription: string;
	readonly limitMinimum: number;
	readonly limit: number;
	readonly onLimit: (value: number) => void;
	readonly change: (edit: (actions: QuickActionConfig) => void) => void;
	/** Settings only this kind has, under its limit. */
	readonly extra?: ReactNode;
}) {
	const { workspace, draft, update } = useDraft();
	const action = draft.quick_actions[kind];
	const results = kind === "mutes" ? "quick_mute_results" : "quick_purge_results";
	const resultChannels = draft.logging[results].webhooks.map(webhook => webhook.channel_id);
	const scoped = (type: QuickActionChannelScope["type"]) =>
		action.channel_scopes.filter(scope => scope.type === type).map(scope => scope.channel_id);
	const included = scoped("Include");
	const excluded = scoped("Exclude");
	const setScopes = (type: QuickActionChannelScope["type"], ids: string[]) =>
		change(actions => {
			actions[kind].channel_scopes = [
				...actions[kind].channel_scopes.filter(scope => scope.type !== type),
				...ids.map(channel_id => ({ channel_id, type }))
			];
		});
	// A channel can only be in one list, so each list leaves out the other's.
	const channelsFor = (other: readonly string[]) =>
		workspace.channels.filter(channel => !other.includes(channel.id));

	return (
		<SettingSection label={title}>
			<SettingBox
				title={`Allow ${title.toLowerCase()}s`}
				description={description}
				control={
					<Switch
						checked={action.enabled}
						aria-label={`Allow ${title.toLowerCase()}s`}
						onCheckedChange={checked =>
							change(actions => void (actions[kind].enabled = checked))
						}
					/>
				}
				details={
					<Reveal isOpen={action.enabled}>
						<div className="mt-4 grid gap-5 border-t border-white/[0.06] pt-4">
							<div className="flex items-center gap-5">
								<span className="grid flex-1 gap-0.5">
									<span className="text-[15.5px] font-semibold">
										{limitTitle}
									</span>
									<span className="text-[14.5px] text-muted-foreground">
										{limitDescription}
									</span>
								</span>
								<CountInput
									label={limitTitle}
									value={limit}
									minimum={limitMinimum}
									maximum={500}
									onChange={onLimit}
								/>
							</div>
							{extra}
							<Labeled
								title="Who can use it"
								description="Members with any of these roles can set it up and use it."
							>
								<EntityPicker
									label={`Roles that can use ${title.toLowerCase()}`}
									noun="role"
									value={action.allowed_roles}
									roles={workspace.roles}
									onChange={roles =>
										change(
											actions =>
												void (actions[kind].allowed_roles =
													roles)
										)
									}
								/>
							</Labeled>
							<Labeled
								title="Where results go"
								description={`What moderators see after a ${title.toLowerCase()}, with the purged messages as a file, and why one couldn't run. Up to ${MaximumLogChannels} channels.`}
							>
								<EntityPicker
									label={`Channels for ${title.toLowerCase()} results`}
									noun="channel"
									value={resultChannels}
									channels={workspace.channels.filter(
										channel =>
											POSTABLE.has(channel.type) ||
											resultChannels.includes(channel.id)
									)}
									maximum={MaximumLogChannels}
									emptyLabel="Not sent anywhere"
									onChange={ids =>
										update(
											config =>
												void (config.logging[results].webhooks =
													ids.map(pendingWebhook))
										)
									}
								/>
							</Labeled>
							<div className="grid grid-cols-2 gap-5 max-md:grid-cols-1">
								<Labeled
									title="Only in"
									description="Leave empty to allow it everywhere."
								>
									<EntityPicker
										label={`Channels ${title.toLowerCase()} works in`}
										noun="channel"
										value={included}
										channels={channelsFor(excluded)}
										onChange={ids => setScopes("Include", ids)}
									/>
								</Labeled>
								<Labeled
									title="Never in"
									description="Picking a category covers its channels."
								>
									<EntityPicker
										label={`Channels ${title.toLowerCase()} doesn't work in`}
										noun="channel"
										value={excluded}
										channels={channelsFor(included)}
										onChange={ids => setScopes("Exclude", ids)}
									/>
								</Labeled>
							</div>
							<div className="flex items-center gap-5">
								<span className="grid flex-1 gap-0.5">
									<span className="text-[15.5px] font-semibold">
										Also need Discord permissions
									</span>
									<span className="text-[14.5px] text-muted-foreground">
										{kind === "mutes"
											? "Using it also takes the Timeout Members permission."
											: "Using it also takes Manage Messages in that channel."}
									</span>
								</span>
								<Switch
									checked={action.require_discord_permissions}
									aria-label={`${title} also needs Discord permissions`}
									onCheckedChange={checked =>
										change(
											actions =>
												void (actions[
													kind
												].require_discord_permissions = checked)
										)
									}
								/>
							</div>
						</div>
					</Reveal>
				}
			/>
		</SettingSection>
	);
}
