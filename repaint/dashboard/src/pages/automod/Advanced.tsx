import { Reveal } from "@/components/message-editor/Parts";
import { EntityPicker } from "@/components/settings/Pickers";
import { SettingBox, SettingSection, SubpageHeader } from "@/components/settings/Layout";
import { Switch } from "@/components/ui/Switch";
import { useDraft } from "@/lib/Draft";
import { Labeled } from "@/pages/moderation/Shared";
import { MessagesSection } from "./Actions";
import { RuleSection } from "./Rules";

/**
 * Auto Moderation › Advanced: rules that check messages and names, and the messages they send.
 */
export function Advanced() {
	const { workspace, draft, update } = useDraft();
	const automod = draft.automod;

	return (
		<>
			<SubpageHeader title="Advanced Auto Moderation">
				<p className="text-[17px] text-muted-foreground">
					Rules check messages and names for words, patterns, links and spam, then do
					what you choose, such as deleting the message or alerting your moderators.
				</p>
			</SubpageHeader>

			<SettingSection>
				<SettingBox
					title="Run rules"
					description="Turn this off to pause every message and name rule at once."
					control={
						<Switch
							checked={automod.enabled}
							aria-label="Run rules"
							onCheckedChange={checked =>
								update(config => void (config.automod.enabled = checked))
							}
						/>
					}
				/>
			</SettingSection>

			<RuleSection kind="message" />
			<RuleSection kind="name" />

			<SettingSection label="Name cleanup">
				<SettingBox
					title="Remove leading symbols"
					description="Strips symbols such as ! from the start of names, so members can't sort themselves to the top of the member list. Runs apart from the name rules."
					control={
						<Switch
							checked={automod.dehoist_names}
							aria-label="Remove leading symbols"
							onCheckedChange={checked =>
								update(
									config => void (config.automod.dehoist_names = checked)
								)
							}
						/>
					}
					details={
						<Reveal isOpen={automod.dehoist_names}>
							<div className="mt-4 border-t border-white/[0.06] pt-4">
								<Labeled
									title="Members who keep them"
									description="Members with these roles keep their symbols."
								>
									<EntityPicker
										label="Roles that keep their symbols"
										noun="role"
										value={automod.dehoist_exempt_roles}
										roles={workspace.roles}
										maximum={25}
										onChange={roles =>
											update(
												config =>
													void (config.automod.dehoist_exempt_roles =
														roles)
											)
										}
									/>
								</Labeled>
							</div>
						</Reveal>
					}
				/>
			</SettingSection>

			<MessagesSection />
		</>
	);
}
