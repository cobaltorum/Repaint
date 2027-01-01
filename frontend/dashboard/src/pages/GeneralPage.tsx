import { useId, useState, type ReactNode } from "react";
import { EntityPicker } from "@/components/settings/Pickers";
import { PageHeader, SettingBox, SettingSection } from "@/components/settings/Layout";
import { Button } from "@/components/ui/Button";
import {
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle
} from "@/components/ui/Dialog";
import { Switch } from "@/components/ui/Switch";
import { useDraft } from "@/lib/Draft";
import { findPage } from "@/lib/Pages";
import { cn } from "@/lib/Utils";

/**
 * What saving checks, with each setting the Discord permission it needs.
 */
const PERMISSION_EXAMPLES: readonly { readonly setting: string; readonly permission: string }[] = [
	{ setting: "A trigger that deletes messages", permission: "Manage Messages" },
	{ setting: "A custom command that times members out", permission: "Timeout Members" },
	{
		setting: "A command that gives or takes a role",
		permission: "Manage Roles, and the role must be below their highest"
	}
];

/**
 * What an editor could have Repaint do, once saving no longer checks their permissions.
 */
const UNCHECKED_ABILITIES: readonly string[] = [
	"Ban, kick, or time out members through rules and commands",
	"Give or take roles above their own",
	"Delete messages, rename members, and post in any channel"
];

/**
 * General settings: who can change this server's settings, and who can open its moderation
 * dashboard. Only the owner and administrators can change either.
 */
export function GeneralPage() {
	const { workspace, draft, update } = useDraft();
	const [isConfirmingOff, setConfirmingOff] = useState(false);
	const page = findPage("general");
	const access = draft.dashboard;
	const isLocked = !workspace.canManageAccess;
	const lockedNote = isLocked
		? "Only the server owner and administrators can change who has access."
		: undefined;

	if (!page) return null;

	return (
		<>
			<PageHeader icon={page.icon} title={page.title} />

			<SettingSection label="Dashboard access" note={lockedNote}>
				<SettingBox
					title="Allowed users"
					description="Members who can change this server's settings. The owner, administrators, and members with Manage Server always can."
				>
					<EntityPicker
						noun="user"
						label="Allowed users"
						value={access.users}
						disabled={isLocked}
						onChange={users =>
							update(config => void (config.dashboard.users = users))
						}
					/>
				</SettingBox>
				<SettingBox
					title="Allowed roles"
					description="Members with any of these roles can change this server's settings."
				>
					<EntityPicker
						noun="role"
						label="Allowed roles"
						roles={workspace.roles}
						value={access.roles}
						disabled={isLocked}
						onChange={roles =>
							update(config => void (config.dashboard.roles = roles))
						}
					/>
				</SettingBox>
				<PermissionCheckSetting
					control={
						<Switch
							checked={access.require_editor_permissions}
							disabled={isLocked}
							aria-label="Check permissions when saving"
							onCheckedChange={checked => {
								if (checked)
									update(
										config =>
											void (config.dashboard.require_editor_permissions = true)
									);
								else setConfirmingOff(true);
							}}
						/>
					}
				/>
			</SettingSection>

			<SettingSection
				label="Moderation dashboard access"
				help="The moderation dashboard shows this server's cases, reports, and audit log. Opening it doesn't let anyone change settings, and who can review cases, reports, or ban requests is set by each feature's own settings."
				note={lockedNote}
			>
				<SettingBox
					title="Allowed users"
					description="Members who can open the moderation dashboard."
				>
					<EntityPicker
						noun="user"
						label="Allowed moderation users"
						value={access.moderation_users}
						disabled={isLocked}
						onChange={users =>
							update(
								config => void (config.dashboard.moderation_users = users)
							)
						}
					/>
				</SettingBox>
				<SettingBox
					title="Allowed roles"
					description="Members with any of these roles can open the moderation dashboard."
				>
					<EntityPicker
						noun="role"
						label="Allowed moderation roles"
						roles={workspace.roles}
						value={access.moderation_roles}
						disabled={isLocked}
						onChange={roles =>
							update(
								config => void (config.dashboard.moderation_roles = roles)
							)
						}
					/>
				</SettingBox>
			</SettingSection>

			<Dialog open={isConfirmingOff} onOpenChange={setConfirmingOff}>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>Stop checking permissions?</DialogTitle>
						<DialogDescription>
							Anyone with dashboard access could then have Repaint do what
							Discord wouldn't let them do themselves:
						</DialogDescription>
					</DialogHeader>
					<ul className="grid list-disc gap-1 pl-5 text-muted-foreground">
						{UNCHECKED_ABILITIES.map(ability => (
							<li key={ability}>{ability}</li>
						))}
					</ul>
					<DialogFooter>
						<DialogClose asChild>
							<Button variant="secondary">Keep checking</Button>
						</DialogClose>
						<Button
							variant="destructive"
							onClick={() => {
								update(
									config =>
										void (config.dashboard.require_editor_permissions = false)
								);
								setConfirmingOff(false);
							}}
						>
							Stop checking
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</>
	);
}

/**
 * The permission check: one line of description, and a few examples behind "Read more…". The
 * examples open under the whole row, so the switch stays centred on the title and description.
 */
function PermissionCheckSetting({ control }: { readonly control: ReactNode }) {
	const [isOpen, setOpen] = useState(false);
	const examplesId = useId();

	return (
		<SettingBox
			title="Check native permissions before saving"
			control={control}
			description={
				<>
					Whoever saves a setting needs the Discord permission for what it makes
					Repaint do.{" "}
					<button
						type="button"
						aria-expanded={isOpen}
						aria-controls={examplesId}
						className="font-medium text-lilac underline-offset-4 hover:underline"
						onClick={() => setOpen(open => !open)}
					>
						{isOpen ? "Read less" : "Read more…"}
					</button>
				</>
			}
			details={
				<span
					id={examplesId}
					className={cn(
						"grid text-[15.5px] text-muted-foreground transition-[grid-template-rows,opacity] duration-300 ease-out-quint",
						isOpen ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0"
					)}
					inert={!isOpen}
				>
					<span className="overflow-hidden">
						<span className="mt-3 grid gap-1.5">
							{PERMISSION_EXAMPLES.map(example => (
								<span key={example.setting} className="flex gap-2">
									<span aria-hidden="true" className="text-subtle">
										•
									</span>
									<span>
										{example.setting} needs{" "}
										<strong className="font-semibold text-foreground">
											{example.permission}
										</strong>
										.
									</span>
								</span>
							))}
							<span className="mt-1">
								This only affects new entries, and never the server owner.
							</span>
							<span>
								Turning it off lets anyone with dashboard access setup
								actions they couldn't take themselves.
							</span>
						</span>
					</span>
				</span>
			}
		/>
	);
}
