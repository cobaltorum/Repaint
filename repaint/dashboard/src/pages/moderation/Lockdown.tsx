import type { LockdownConfig } from "@repaint/config";
import { Reveal } from "@/components/message-editor/Parts";
import { SettingBox, SettingSection, SubpageHeader } from "@/components/settings/Layout";
import { Checkbox } from "@/components/ui/Checkbox";
import { useDraft } from "@/lib/Draft";
import { LOCK_PERMISSION_GROUPS } from "@/lib/Moderation";
import { PickerBox, SwitchBox } from "./Shared";

/** Text, announcement, voice, stage, forum and media channels: the kinds a lock can change. */
const LOCKABLE = new Set([0, 2, 5, 13, 15, 16]);

/**
 * Moderation › Lockdown: what a lock takes away, from whom, and which channels a lockdown locks.
 */
export function Lockdown() {
	const { workspace, draft, update } = useDraft();
	const settings = draft.lockdown;
	const change = (edit: (lockdown: LockdownConfig) => void) =>
		update(config => edit(config.lockdown));

	return (
		<>
			<SubpageHeader title="Lockdown">
				<p className="text-[17px] text-muted-foreground">
					Moderators lock one channel with /lock, or every lockdown channel at once
					with /lockdown, to stop members from talking.
				</p>
			</SubpageHeader>

			<SettingSection label="What a lock does">
				<SettingBox
					title="Permissions taken away"
					description="Locked roles lose these in the channel until it's unlocked."
					details={
						<div className="mt-4 flex flex-col gap-5 border-t border-white/[0.06] pt-4">
							{LOCK_PERMISSION_GROUPS.map(group => (
								<fieldset key={group.label} className="grid gap-2.5">
									<legend className="mb-2.5 text-[15px] font-semibold">
										{group.label}
									</legend>
									<div className="flex flex-wrap gap-2">
										{group.permissions.map(([permission, label]) => (
											<label
												key={permission}
												className="flex h-10 cursor-pointer items-center gap-2.5 rounded-[6px] bg-secondary px-3.5 text-[15px] transition-colors hover:bg-control-hover"
											>
												<Checkbox
													checked={settings.denied_permissions.includes(
														permission
													)}
													onCheckedChange={checked =>
														change(lockdown => {
															const next = new Set(
																lockdown.denied_permissions
															);

															if (checked)
																next.add(
																	permission
																);
															else
																next.delete(
																	permission
																);
															lockdown.denied_permissions =
																LOCK_PERMISSION_GROUPS.flatMap(
																	entry =>
																		entry.permissions
																)
																	.map(
																		([
																			name
																		]) => name
																	)
																	.filter(name =>
																		next.has(
																			name
																		)
																	);
														})
													}
												/>
												{label}
											</label>
										))}
									</div>
								</fieldset>
							))}
							<Reveal gap={20} isOpen={!settings.denied_permissions.length}>
								<p className="text-[15px] text-destructive">
									Pick at least one, or a lock does nothing. Saving is
									blocked until you do.
								</p>
							</Reveal>
							<Reveal
								gap={20}
								isOpen={settings.denied_permissions.includes("ViewChannel")}
							>
								<p className="text-[15px] text-warning">
									Taking away View channel hides locked channels from
									these roles completely.
								</p>
							</Reveal>
						</div>
					}
				/>
				<PickerBox
					title="Locked roles"
					description="The roles a lock applies to. With none, only @everyone is locked."
					value={settings.locked_roles}
					maximum={25}
					onChange={roles =>
						change(lockdown => void (lockdown.locked_roles = roles))
					}
				/>
				<SwitchBox
					title="Locking needs a reason"
					description="Moderators give a reason to lock or unlock."
					checked={settings.enforce_reason}
					onChange={checked =>
						change(lockdown => void (lockdown.enforce_reason = checked))
					}
				/>
			</SettingSection>

			<SettingSection label="Server lockdown">
				<PickerBox
					title="Lockdown channels"
					description="The channels /lockdown locks all at once."
					noun="channel"
					channels={workspace.channels.filter(channel => LOCKABLE.has(channel.type))}
					value={settings.lockdown_channels}
					maximum={250}
					onChange={channels =>
						change(lockdown => void (lockdown.lockdown_channels = channels))
					}
				/>
			</SettingSection>
		</>
	);
}
