import { ChannelSelect, EntityPicker } from "@/components/settings/Pickers";
import { DelayInput } from "@/components/settings/Inputs";
import { SettingSection, SubpageHeader, ModerationLink } from "@/components/settings/Layout";
import { useDraft } from "@/lib/Draft";
import { pendingWebhook } from "@/lib/Logging";
import { Labeled } from "@/pages/moderation/Shared";
import { Select } from "@/pages/commands/editor/Fields";
import { Row } from "../Shared";
import { AI_PARENT, Card, NumberRow, SwitchRow, useDetection } from "./Parts";

/**
 * AI Auto Moderation › Alerts and review: where cases are posted, and who reviews them.
 */
export function AlertsReview() {
	const { workspace } = useDraft();
	const { detection, change } = useDetection();

	return (
		<>
			<SubpageHeader title="Alerts and review" parents={AI_PARENT}>
				<p className="text-[17px] text-muted-foreground">
					Where cases are posted for your moderators, and who may close them.
				</p>
				<ModerationLink page="queue" search={{ show: "case" }} className="mt-2">
					Review open cases in the Queue
				</ModerationLink>
			</SubpageHeader>

			<SettingSection label="Alerts">
				<Card>
					<Row
						title="Alert channel"
						description="Cases are posted here with what was flagged, so use an age-restricted channel. Media is only scanned while one is set."
					>
						<ChannelSelect
							label="Alert channel"
							value={detection.alerts.webhook?.channel_id ?? ""}
							channels={workspace.channels}
							emptyLabel="No alerts"
							className="w-72 max-sm:w-full"
							onChange={next =>
								change(
									settings =>
										void (settings.alerts.webhook = next
											? pendingWebhook(next)
											: null)
								)
							}
						/>
					</Row>
					<Labeled
						title="Mention"
						description="When a case opens. Its alert is edited as it changes, never posted again."
					>
						<EntityPicker
							label="Roles mentioned on alerts"
							noun="role"
							value={detection.alerts.mention_roles}
							roles={workspace.roles}
							maximum={10}
							onChange={roles =>
								change(
									settings =>
										void (settings.alerts.mention_roles = roles)
								)
							}
						/>
					</Labeled>
					<Row
						title="Mention again"
						description="Whether an open case mentions these roles again, with a short note under its alert. A climbing score mentions at most every 10 minutes."
					>
						<Select
							label="Mention again"
							value={detection.alerts.mention_again}
							options={[
								{ value: "never", label: "Never" },
								{ value: "escalation", label: "When a flow escalates it" },
								{ value: "band", label: "When it escalates or gets worse" }
							]}
							className="w-72"
							onChange={value =>
								change(
									settings =>
										void (settings.alerts.mention_again =
											value as typeof detection.alerts.mention_again)
								)
							}
						/>
					</Row>
				</Card>
			</SettingSection>

			<SettingSection label="Review">
				<Card>
					<Labeled
						title="Reviewers"
						description="Who can close cases. Server admins always can. Reports and ban requests have their own reviewers."
					>
						<EntityPicker
							label="Reviewer roles"
							noun="role"
							value={detection.reviewer_roles}
							roles={workspace.roles}
							maximum={25}
							onChange={roles =>
								change(settings => void (settings.reviewer_roles = roles))
							}
						/>
					</Labeled>
					<Row
						title="Punishment cooldown"
						description="After a member is punished automatically, flows don't punish them again this soon, unless more severely."
					>
						<DelayInput
							label="Punishment cooldown"
							offLabel="None"
							maximum={3_600_000}
							value={detection.punishment_cooldown_ms || null}
							onChange={delay =>
								change(
									settings =>
										void (settings.punishment_cooldown_ms =
											delay ?? 0)
								)
							}
						/>
					</Row>
					<SwitchRow
						title="Count members' reports"
						description="Each message report also sends a signal to flows that listen for reports."
						checked={detection.report_signals}
						onChange={checked =>
							change(settings => void (settings.report_signals = checked))
						}
					/>
					<NumberRow
						title="Keep daily figures for"
						description="In days, for the Statistics page: what flows found and what moderators did. At 0 none are kept."
						value={detection.statistics_days}
						minimum={0}
						maximum={730}
						onChange={days =>
							change(settings => void (settings.statistics_days = days))
						}
					/>
				</Card>
			</SettingSection>

			<SettingSection
				label="Live page"
				note="A channel that collects either many signals is marked hot on the moderation dashboard's Live page."
			>
				<Card>
					<NumberRow
						title="Signals in 5 minutes"
						value={detection.live.hot_signals_5m}
						minimum={1}
						maximum={1_000}
						onChange={count =>
							change(settings => void (settings.live.hot_signals_5m = count))
						}
					/>
					<NumberRow
						title="Signals in 15 minutes"
						value={detection.live.hot_signals_15m}
						minimum={1}
						maximum={1_000}
						onChange={count =>
							change(settings => void (settings.live.hot_signals_15m = count))
						}
					/>
				</Card>
			</SettingSection>
		</>
	);
}
