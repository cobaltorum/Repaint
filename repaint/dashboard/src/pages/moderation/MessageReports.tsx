import type { MessageReportConfig } from "@repaint/config";
import { Reveal } from "@/components/message-editor/Parts";
import { DelayInput } from "@/components/settings/Inputs";
import { SettingBox, SettingSection, SubpageHeader } from "@/components/settings/Layout";
import { Switch } from "@/components/ui/Switch";
import { useDraft } from "@/lib/Draft";
import { REPORT_DELETERS, REPORT_OUTCOMES, durationToMs, msToDuration } from "@/lib/Moderation";
import { Select } from "@/pages/commands/editor/Fields";
import {
	Labeled,
	PickerBox,
	ReminderSection,
	ReviewChannelBox,
	SwitchBox,
	TextInput
} from "./Shared";

/**
 * Moderation › Message reports: members report messages, and reviewers resolve or disregard them.
 */
export function MessageReports() {
	const { draft, update } = useDraft();
	const settings = draft.message_reports;
	const change = (edit: (reports: MessageReportConfig) => void) =>
		update(config => edit(config.message_reports));
	const pingsHere = settings.notify_roles.includes("here");
	const autoClose = settings.auto_disregard_after
		? durationToMs(settings.auto_disregard_after)
		: null;

	return (
		<>
			<SubpageHeader title="Message reports">
				<p className="text-[17px] text-muted-foreground">
					Members report messages from the message menu, and your reviewers resolve
					or disregard them.
				</p>
			</SubpageHeader>

			<SettingSection>
				<SwitchBox
					title="Let members report messages"
					checked={settings.enabled}
					onChange={checked => change(reports => void (reports.enabled = checked))}
				/>
				<ReviewChannelBox
					title="Review channel"
					description="Where new reports are posted for reviewers."
					value={settings.webhook}
					onChange={webhook => change(reports => void (reports.webhook = webhook))}
				/>
			</SettingSection>

			<SettingSection label="Who's involved">
				<PickerBox
					title="Reviewers"
					description="Only members with these roles can review reports. Discord permissions don't count."
					value={settings.reviewer_roles}
					onChange={roles =>
						change(reports => void (reports.reviewer_roles = roles))
					}
				/>
				<PickerBox
					title="Pinged for new reports"
					value={settings.notify_roles.filter(role => role !== "here")}
					onChange={roles =>
						change(
							reports =>
								void (reports.notify_roles = pingsHere
									? ["here", ...roles]
									: roles)
						)
					}
				/>
				<SwitchBox
					title="Also ping @here"
					checked={pingsHere}
					onChange={checked =>
						change(reports => {
							const roles = reports.notify_roles.filter(
								role => role !== "here"
							);

							reports.notify_roles = checked ? ["here", ...roles] : roles;
						})
					}
				/>
				<PickerBox
					title="Can't be reported"
					description="Messages from members with these roles can't be reported."
					value={settings.immune_roles}
					onChange={roles => change(reports => void (reports.immune_roles = roles))}
				/>
				<PickerBox
					title="Blocked from reporting"
					description="These members can't report messages. Blocks given from a report keep their end date."
					noun="user"
					value={settings.blacklisted_users.map(block => block.user_id)}
					onChange={ids =>
						change(reports => {
							const kept = new Map(
								reports.blacklisted_users.map(block => [
									block.user_id,
									block
								])
							);

							reports.blacklisted_users = ids.map(
								id => kept.get(id) ?? { user_id: id, until: null }
							);
						})
					}
				/>
				<SwitchBox
					title="Reviewers also need Discord permissions"
					description="Acting on a report also takes what doing it yourself would, such as /ban and Ban Members."
					checked={settings.require_discord_permissions}
					onChange={checked =>
						change(
							reports => void (reports.require_discord_permissions = checked)
						)
					}
				/>
			</SettingSection>

			<SettingSection label="Reporting">
				<SettingBox
					title="Ask for a reason"
					description="Reporters fill in a form before the report is sent."
					control={
						<Switch
							checked={settings.enforce_report_reason}
							aria-label="Ask for a reason"
							onCheckedChange={checked =>
								change(
									reports =>
										void (reports.enforce_report_reason = checked)
								)
							}
						/>
					}
					details={
						// Only one of the two is open, so no gap between them.
						<div className="mt-4 grid border-t border-white/[0.06] pt-4">
							<Reveal isOpen={settings.enforce_report_reason}>
								<div className="grid grid-cols-2 gap-5 max-sm:grid-cols-1">
									<Labeled title="Form title">
										<TextInput
											label="Form title"
											value={settings.reason_modal.title}
											maxLength={45}
											isRequired
											onChange={text =>
												change(
													reports =>
														void (reports.reason_modal.title =
															text!)
												)
											}
										/>
									</Labeled>
									<Labeled title="Field name">
										<TextInput
											label="Field name"
											value={settings.reason_modal.label}
											maxLength={45}
											isRequired
											onChange={text =>
												change(
													reports =>
														void (reports.reason_modal.label =
															text!)
												)
											}
										/>
									</Labeled>
									<div className="col-span-full">
										<Labeled title="Hint in the field">
											<TextInput
												label="Hint in the field"
												value={
													settings.reason_modal.placeholder
												}
												placeholder="None"
												maxLength={100}
												onChange={text =>
													change(
														reports =>
															void (reports.reason_modal.placeholder =
																text)
													)
												}
											/>
										</Labeled>
									</div>
								</div>
							</Reveal>
							<Reveal isOpen={!settings.enforce_report_reason}>
								<Labeled
									title="Reason used instead"
									description="What a report says when no reason is asked for."
								>
									<TextInput
										label="Reason used instead"
										value={settings.default_reason}
										placeholder="No reason"
										maxLength={1_024}
										onChange={text =>
											change(
												reports =>
													void (reports.default_reason =
														text)
											)
										}
									/>
								</Labeled>
							</Reveal>
						</div>
					}
				/>
				<SwitchBox
					title="Only members' messages"
					description="Messages from people who already left the server can't be reported."
					checked={settings.enforce_member_in_guild}
					onChange={checked =>
						change(reports => void (reports.enforce_member_in_guild = checked))
					}
				/>
			</SettingSection>

			<SettingSection label="After review">
				<SwitchBox
					title="Delete reviewed reports"
					description="Remove a report from the review channel once it's handled, instead of marking it."
					checked={settings.delete_submission_on_review}
					onChange={checked =>
						change(
							reports => void (reports.delete_submission_on_review = checked)
						)
					}
				/>
				<SwitchBox
					title="Resolving deletes the message"
					description="Marking a report resolved also deletes the reported message."
					checked={settings.automation.delete_message_on_resolve}
					onChange={checked =>
						change(
							reports =>
								void (reports.automation.delete_message_on_resolve =
									checked)
						)
					}
				/>
				<SettingBox
					title="Disregard untouched reports"
					description="Reports nobody reviews are closed after this long."
					control={
						<DelayInput
							label="Disregard untouched reports after"
							offLabel="Never"
							value={autoClose}
							onChange={delay =>
								change(
									reports =>
										void (reports.auto_disregard_after =
											delay === null ? null : msToDuration(delay))
								)
							}
						/>
					}
				/>
				<SettingBox
					title="When a reported message is deleted"
					description="What happens to its waiting report, by who deleted it."
					details={
						<div className="mt-4 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 border-t border-white/[0.06] pt-4 sm:gap-x-5">
							{REPORT_DELETERS.map(([key, label]) => (
								<div key={key} className="contents">
									<span className="text-[15.5px]">{label}</span>
									<Select
										label={`When ${label.toLowerCase()} deletes it`}
										value={
											settings.automation.on_message_deleted[key]
										}
										options={REPORT_OUTCOMES.map(([value, name]) => ({
											value,
											label: name
										}))}
										className="w-40 sm:w-48"
										onChange={value =>
											change(
												reports =>
													void (reports.automation.on_message_deleted[
														key
													] =
														value as (typeof REPORT_OUTCOMES)[number][0])
											)
										}
									/>
								</div>
							))}
						</div>
					}
				/>
			</SettingSection>

			<ReminderSection
				noun="reports"
				value={settings.reminder}
				onChange={edit => change(reports => edit(reports.reminder))}
			/>
		</>
	);
}
