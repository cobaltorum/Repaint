import type { BanRequestConfig } from "@repaint/config";
import { DelayInput } from "@/components/settings/Inputs";
import { SettingBox, SettingSection, SubpageHeader } from "@/components/settings/Layout";
import { useDraft } from "@/lib/Draft";
import { PickerBox, ReminderSection, ReviewChannelBox, SwitchBox } from "./Shared";

/**
 * Moderation › Ban requests: moderators ask for a ban, and a reviewer accepts or denies it.
 */
export function BanRequests() {
	const { draft, update } = useDraft();
	const settings = draft.ban_requests;
	const change = (edit: (requests: BanRequestConfig) => void) =>
		update(config => edit(config.ban_requests));
	const seconds = settings.delete_message_seconds;

	return (
		<>
			<SubpageHeader title="Ban requests">
				<p className="text-[17px] text-muted-foreground">
					Moderators ask for a ban, and a reviewer accepts or denies it.
				</p>
			</SubpageHeader>

			<SettingSection>
				<SwitchBox
					title="Let moderators request bans"
					checked={settings.enabled}
					onChange={checked => change(requests => void (requests.enabled = checked))}
				/>
				<ReviewChannelBox
					title="Review channel"
					description="Where new requests are posted for reviewers."
					value={settings.webhook}
					onChange={webhook => change(requests => void (requests.webhook = webhook))}
				/>
			</SettingSection>

			<SettingSection label="Who's involved">
				<PickerBox
					title="Reviewers"
					description="Only members with these roles can accept or deny requests. Discord permissions don't count."
					value={settings.reviewer_roles}
					onChange={roles =>
						change(requests => void (requests.reviewer_roles = roles))
					}
				/>
				<PickerBox
					title="Pinged for new requests"
					value={settings.notify_roles}
					onChange={roles =>
						change(requests => void (requests.notify_roles = roles))
					}
				/>
				<PickerBox
					title="Can't be requested"
					description="Members with these roles can't have a ban requested against them."
					value={settings.immune_roles}
					onChange={roles =>
						change(requests => void (requests.immune_roles = roles))
					}
				/>
				<SwitchBox
					title="Reviewers also need Discord permissions"
					description="Accepting a request also takes what banning yourself would: /ban and Ban Members."
					checked={settings.require_discord_permissions}
					onChange={checked =>
						change(
							requests => void (requests.require_discord_permissions = checked)
						)
					}
				/>
			</SettingSection>

			<SettingSection label="Requests">
				<SwitchBox
					title="Requests need a reason"
					checked={settings.enforce_submission_reason}
					onChange={checked =>
						change(
							requests => void (requests.enforce_submission_reason = checked)
						)
					}
				/>
				<SwitchBox
					title="Denials need a reason"
					checked={settings.enforce_deny_reason}
					onChange={checked =>
						change(requests => void (requests.enforce_deny_reason = checked))
					}
				/>
				<SwitchBox
					title="Time out while waiting"
					description="The member is timed out until the request is reviewed, if they're still in the server."
					checked={settings.automatically_timeout}
					onChange={checked =>
						change(requests => void (requests.automatically_timeout = checked))
					}
				/>
			</SettingSection>

			<SettingSection label="When accepted">
				<SwitchBox
					title="DM the member"
					description="They're told about the ban before it happens."
					checked={settings.notify_target}
					onChange={checked =>
						change(requests => void (requests.notify_target = checked))
					}
				/>
				<SettingBox
					title="Delete their recent messages"
					description="How far back the ban deletes their messages. Discord allows up to 7 days."
					control={
						<DelayInput
							label="Delete messages from the last"
							offLabel="Don't delete"
							maximum={604_800_000}
							value={
								seconds === null || seconds === 0 ? null : seconds * 1_000
							}
							onChange={delay =>
								change(
									requests =>
										void (requests.delete_message_seconds =
											delay === null
												? null
												: Math.round(delay / 1_000))
								)
							}
						/>
					}
				/>
			</SettingSection>

			<ReminderSection
				noun="requests"
				value={settings.reminder}
				onChange={edit => change(requests => edit(requests.reminder))}
			/>
		</>
	);
}
