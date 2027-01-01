import type { JoinProtectionAction, ModerationJoinProtection } from "@repaint/rules";
import { Reveal } from "@/components/message-editor/Parts";
import { DelayInput } from "@/components/settings/Inputs";
import { EntityPicker } from "@/components/settings/Pickers";
import { SettingBox, SettingSection, SubpageHeader } from "@/components/settings/Layout";
import { Switch } from "@/components/ui/Switch";
import { useDraft } from "@/lib/Draft";
import { Select } from "@/pages/commands/editor/Fields";
import { Labeled } from "@/pages/moderation/Shared";
import { DisguiseRows, Row, useDictionaries } from "./Shared";

type Change = (edit: (settings: ModerationJoinProtection) => void) => void;

/** What can happen to a member who fails screening. */
const ACTIONS: readonly { readonly value: JoinProtectionAction; readonly label: string }[] = [
	{ value: "None", label: "Only log them" },
	{ value: "AddRoles", label: "Give them roles" },
	{ value: "Kick", label: "Kick them" },
	{ value: "Ban", label: "Ban them" }
];

const DAY = 86_400_000;

/**
 * Auto Moderation › Join Protection: screening new members.
 */
export function JoinProtection() {
	const { draft, update } = useDraft();
	const settings = draft.join_protection;
	const change: Change = edit => update(config => edit(config.join_protection));

	return (
		<>
			<SubpageHeader title="Join Protection">
				<p className="text-[17px] text-muted-foreground">
					Check new members as they join. Anyone who fails is logged in the Join
					protection log.
				</p>
			</SubpageHeader>

			<SettingSection label="Screening">
				<SettingBox
					title="Screen new members"
					description="Check every member who joins against the rules below. Bots are never screened."
					control={
						<Switch
							checked={settings.screen_joins}
							aria-label="Screen new members"
							onCheckedChange={checked =>
								change(joins => void (joins.screen_joins = checked))
							}
						/>
					}
					details={
						<Reveal isOpen={settings.screen_joins}>
							<Screening change={change} />
						</Reveal>
					}
				/>
			</SettingSection>
		</>
	);
}

/**
 * What fails screening, and what happens then.
 */
function Screening({ change }: { readonly change: Change }) {
	const { draft } = useDraft();
	const settings = draft.join_protection;
	const patterns = useDictionaries("Patterns");

	return (
		<div className="mt-4 grid gap-5 border-t border-border pt-4">
			<Row
				title="Youngest account allowed"
				description="Accounts younger than this fail screening."
			>
				<DelayInput
					label="Youngest account allowed"
					offLabel="Any age"
					value={settings.minimum_account_age_ms}
					minimum={60_000}
					maximum={365 * DAY}
					onChange={value =>
						change(joins => void (joins.minimum_account_age_ms = value))
					}
				/>
			</Row>
			<Row
				title="Require a profile picture"
				description="Accounts that still have Discord's default picture fail screening."
			>
				<Switch
					checked={settings.require_avatar}
					aria-label="Require a profile picture"
					onCheckedChange={checked =>
						change(joins => void (joins.require_avatar = checked))
					}
				/>
			</Row>
			<div className="flex flex-col">
				<Labeled
					title="Blocked name patterns"
					description={
						patterns.length
							? "A username or display name matching a pattern in any of these dictionaries fails screening. Letter casing is ignored."
							: "Make a Patterns dictionary first, then pick it here."
					}
				>
					<EntityPicker
						label="Blocked name pattern dictionaries"
						noun="dictionary"
						value={settings.blocked_username_pattern_dictionaries}
						dictionaries={patterns}
						maximum={25}
						onChange={ids =>
							change(
								joins =>
									void (joins.blocked_username_pattern_dictionaries =
										ids)
							)
						}
					/>
				</Labeled>
				<Reveal isOpen={settings.blocked_username_pattern_dictionaries.length > 0}>
					<div className="grid gap-5 pt-5">
						<DisguiseRows
							value={settings}
							onChange={(key, checked) =>
								change(joins => void (joins[key] = checked))
							}
						/>
					</div>
				</Reveal>
			</div>
			<Outcome
				title="When a member fails"
				action={settings.screening_action}
				roles={settings.screening_roles}
				onAction={value => change(joins => void (joins.screening_action = value))}
				onRoles={roles => change(joins => void (joins.screening_roles = roles))}
			/>
		</div>
	);
}

/**
 * What happens to a member, and the roles they get when that's giving roles.
 */
function Outcome({
	title,
	action,
	roles,
	onAction,
	onRoles
}: {
	readonly title: string;
	readonly action: JoinProtectionAction;
	readonly roles: readonly string[];
	readonly onAction: (action: JoinProtectionAction) => void;
	readonly onRoles: (roles: string[]) => void;
}) {
	const { workspace } = useDraft();

	return (
		<div className="flex flex-col">
			<Row title={title}>
				<Select
					label={title}
					value={action}
					options={ACTIONS}
					className="w-48"
					onChange={value => onAction(value as JoinProtectionAction)}
				/>
			</Row>
			<Reveal isOpen={action === "AddRoles"}>
				<div className="pt-4">
					<Labeled
						title="Roles to give"
						description={
							roles.length
								? "Such as a quarantine role. Up to 10."
								: "Pick at least one role, or nothing happens to them."
						}
					>
						<EntityPicker
							label="Roles to give"
							noun="role"
							value={roles}
							roles={workspace.roles}
							maximum={10}
							onChange={onRoles}
						/>
					</Labeled>
				</div>
			</Reveal>
		</div>
	);
}
