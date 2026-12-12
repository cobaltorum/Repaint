import { BUILT_IN_RISK_KINDS, setRiskCheck, type RiskCheck } from "@repaint/config/detection";
import { tierLimit, type TierId } from "@repaint/config/tiers";
import { useState } from "react";
import { Reveal } from "@/components/message-editor/Parts";
import { ChannelSelect, EntityPicker } from "@/components/settings/Pickers";
import { SettingBox, SettingSection, SubpageHeader } from "@/components/settings/Layout";
import { Switch } from "@/components/ui/Switch";
import { useDraft } from "@/lib/Draft";
import { pendingWebhook } from "@/lib/Logging";
import { Select } from "@/pages/commands/editor/Fields";
import { Labeled } from "@/pages/moderation/Shared";
import { Row } from "../Shared";
import { AI_PARENT, Card, NumberRow, SwitchRow, useDetection } from "./Parts";

/** What each check looks for. */
const DESCRIPTIONS: Record<RiskCheck, string> = {
	young_account: "A member whose Discord account is younger than you set joins.",
	banned_name:
		"A joiner's name, or their avatar where avatars are compared, is close to that of a member banned lately.",
	quick_return: "Someone rejoins soon after a kick, or after their ban was lifted.",
	linked_banned: "A member is linked to an account banned here.",
	join_wave: "Many members join within a short time.",
	copy_paste: "Several new members post nearly the same message.",
	mass_mention: "One message mentions many members or roles.",
	channel_spike: "A channel gets far busier than usual.",
	flag_surge: "A channel collects many signals within a few minutes.",
	hostile_channel:
		"OpenAI's scores of a sample of a channel's messages climb on average. It sends the sample to OpenAI, and needs content scanning on.",
	name_rule: "A member's name matches one of your name rules.",
	join_screen: "Join protection catches a joiner."
};

/** Each check's numbers and switches, with the bounds the schema sets. */
const FIELDS: Partial<
	Record<
		RiskCheck,
		readonly (
			| {
					readonly key: string;
					readonly title: string;
					readonly minimum: number;
					readonly maximum: number;
			  }
			| { readonly key: string; readonly title: string; readonly isSwitch: true }
		)[]
	>
> = {
	young_account: [
		{ key: "younger_than_days", title: "Younger than, in days", minimum: 1, maximum: 365 }
	],
	banned_name: [
		{ key: "alike_percent", title: "How alike, in percent", minimum: 50, maximum: 100 },
		{ key: "banned_within_days", title: "Banned within, in days", minimum: 1, maximum: 90 },
		{ key: "compare_avatars", title: "Compare avatars too", isSwitch: true },
		{
			key: "avatar_alike_percent",
			title: "How alike avatars must be, in percent",
			minimum: 80,
			maximum: 100
		},
		{
			key: "avatar_alone_percent",
			title: "Confidence from the avatar alone, in percent",
			minimum: 1,
			maximum: 100
		}
	],
	quick_return: [
		{ key: "within_days", title: "Rejoins within, in days", minimum: 1, maximum: 90 }
	],
	join_wave: [
		{ key: "joins", title: "Joins", minimum: 2, maximum: 1_000 },
		{ key: "within_seconds", title: "Within, in seconds", minimum: 5, maximum: 3_600 }
	],
	copy_paste: [
		{ key: "members", title: "New members posting it", minimum: 2, maximum: 20 },
		{
			key: "joined_within_hours",
			title: "Who joined within, in hours",
			minimum: 1,
			maximum: 168
		}
	],
	mass_mention: [
		{ key: "mentions", title: "Mentions in one message", minimum: 2, maximum: 100 }
	],
	channel_spike: [
		{
			key: "messages_per_minute",
			title: "Messages a minute, at least",
			minimum: 5,
			maximum: 1_000
		},
		{ key: "times_usual", title: "Times its usual rate", minimum: 2, maximum: 100 }
	],
	flag_surge: [
		{ key: "signals", title: "Signals", minimum: 2, maximum: 1_000 },
		{ key: "within_minutes", title: "Within, in minutes", minimum: 1, maximum: 60 }
	],
	hostile_channel: [
		{ key: "messages", title: "Messages averaged", minimum: 5, maximum: 200 },
		{
			key: "samples_per_minute",
			title: "Most messages sampled a minute",
			minimum: 1,
			maximum: 20
		}
	]
};

const MEAN_SCORES = Array.from({ length: 20 }, (_, index) => (index + 1) * 5).map(percent => ({
	value: String(percent / 100),
	label: `${percent}%`
}));

/**
 * AI Auto Moderation › Risk analysis: checks of joins, names and activity, each with its own switch.
 */
export function RiskAnalysis() {
	const { workspace, update } = useDraft();
	const { detection, change } = useDetection();
	const [refused, setRefused] = useState<RiskCheck | null>(null);
	const risk = detection.risk_analysis;
	const flowLimit = tierLimit("detection_flows", workspace.tier as TierId);

	return (
		<>
			<SubpageHeader title="Risk analysis" parents={AI_PARENT}>
				<p className="text-[17px] text-muted-foreground">
					Checks of who joins and how channels behave. Turning one on adds a Risk
					flow, unless a running flow already takes risk signals.
				</p>
			</SubpageHeader>

			<SettingSection label="Checks">
				{BUILT_IN_RISK_KINDS.map(({ check, label }) => {
					const settings = risk[check] as Record<string, unknown> & {
						enabled: boolean;
					};

					return (
						<SettingBox
							key={check}
							title={label}
							description={DESCRIPTIONS[check]}
							control={
								<Switch
									checked={settings.enabled}
									aria-label={label}
									onCheckedChange={enabled => {
										const next = setRiskCheck(
											detection,
											check,
											enabled,
											flowLimit
										);

										setRefused(next ? null : check);
										if (next)
											update(
												config =>
													void (config.detection =
														next as typeof config.detection)
											);
									}}
								/>
							}
							details={
								<>
									<Reveal isOpen={refused === check}>
										<p
											role="alert"
											className="mt-3 text-[15px] text-destructive"
										>
											This check needs a flow that takes risk
											signals, and all {flowLimit} flows your plan
											allows are in use.
										</p>
									</Reveal>
									{check === "hostile_channel" &&
									!workspace.instance.hasOpenAI ? (
										<p className="mt-3 text-[15px] text-muted-foreground">
											This Repaint instance has no OpenAI key, so
											this check can't run.
										</p>
									) : null}
									<Reveal
										isOpen={
											settings.enabled &&
											Boolean(FIELDS[check]?.length)
										}
									>
										<div className="mt-4 grid gap-5 border-t border-white/[0.06] pt-4">
											{check === "hostile_channel" ? (
												<Row
													title="Hostile at"
													description="The average of OpenAI's scores that makes a channel hostile."
												>
													<Select
														label="Hostile at"
														value={String(
															risk.hostile_channel
																.mean_score
														)}
														options={MEAN_SCORES}
														className="w-28"
														onChange={value =>
															change(
																next =>
																	void (next.risk_analysis.hostile_channel.mean_score =
																		Number(
																			value
																		))
															)
														}
													/>
												</Row>
											) : null}
											{FIELDS[check]?.map(field =>
												"isSwitch" in field ? (
													<SwitchRow
														key={field.key}
														title={field.title}
														checked={
															settings[
																field.key
															] as boolean
														}
														onChange={checked =>
															change(
																next =>
																	void ((
																		next
																			.risk_analysis[
																			check
																		] as Record<
																			string,
																			unknown
																		>
																	)[field.key] =
																		checked)
															)
														}
													/>
												) : (
													<NumberRow
														key={field.key}
														title={field.title}
														value={
															settings[
																field.key
															] as number
														}
														minimum={field.minimum}
														maximum={field.maximum}
														onChange={value =>
															change(
																next =>
																	void ((
																		next
																			.risk_analysis[
																			check
																		] as Record<
																			string,
																			unknown
																		>
																	)[field.key] =
																		value)
															)
														}
													/>
												)
											)}
										</div>
									</Reveal>
								</>
							}
						/>
					);
				})}
			</SettingSection>

			<SettingSection label="Repeats">
				<Card>
					<NumberRow
						title="Wait before repeating"
						description="In minutes. A check waits this long before it tells of the same member or channel again."
						value={risk.cooldown_minutes}
						minimum={1}
						maximum={1_440}
						onChange={minutes =>
							change(
								next => void (next.risk_analysis.cooldown_minutes = minutes)
							)
						}
					/>
				</Card>
			</SettingSection>

			<SettingSection
				label="Peaks"
				note="Peaks are posted without anything members wrote."
			>
				<Card>
					<Row
						title="Peak channel"
						description="Where a peak in activity is posted while it lasts."
					>
						<ChannelSelect
							label="Peak channel"
							value={risk.peaks.webhook?.channel_id ?? ""}
							channels={workspace.channels}
							emptyLabel="Don't post peaks"
							className="w-72 max-sm:w-full"
							onChange={channel =>
								change(
									next =>
										void (next.risk_analysis.peaks.webhook = channel
											? pendingWebhook(channel)
											: null)
								)
							}
						/>
					</Row>
					<Labeled title="Mention" description="When a peak starts.">
						<EntityPicker
							label="Roles mentioned on peaks"
							noun="role"
							value={risk.peaks.mention_roles}
							roles={workspace.roles}
							maximum={10}
							onChange={roles =>
								change(
									next =>
										void (next.risk_analysis.peaks.mention_roles =
											roles)
								)
							}
						/>
					</Labeled>
					<NumberRow
						title="Post the same peak again after"
						description="In minutes."
						value={risk.peaks.repeat_after_minutes}
						minimum={1}
						maximum={1_440}
						onChange={minutes =>
							change(
								next =>
									void (next.risk_analysis.peaks.repeat_after_minutes =
										minutes)
							)
						}
					/>
				</Card>
			</SettingSection>
		</>
	);
}
