import type { JoinProtectionAction, JoinProtectionConfig } from "@repaint/config";
import { Reveal } from "@/components/message-editor/Parts";
import { CountInput, DelayInput } from "@/components/settings/Inputs";
import { EntityPicker } from "@/components/settings/Pickers";
import { SettingBox, SettingSection, SubpageHeader } from "@/components/settings/Layout";
import { Switch } from "@/components/ui/Switch";
import { useDraft } from "@/lib/Draft";
import { Select } from "@/pages/commands/editor/Fields";
import { Labeled } from "@/pages/moderation/Shared";
import { DisguiseRows, Row, useDictionaries } from "./Shared";

type Change = (edit: (settings: JoinProtectionConfig) => void) => void;

/** What can happen to a member who fails screening or joins in a raid. */
const ACTIONS: readonly { readonly value: JoinProtectionAction; readonly label: string }[] = [
	{ value: "None", label: "Only log them" },
	{ value: "AddRoles", label: "Give them roles" },
	{ value: "Kick", label: "Kick them" },
	{ value: "Ban", label: "Ban them" }
];

const DAY = 86_400_000;

/**
 * Auto Moderation › Join Protection: screening new members, and acting on raids.
 */
export function JoinProtection() {
	const { draft, update } = useDraft();
	const settings = draft.join_protection;
	const change: Change = edit => update(config => edit(config.join_protection));

	return (
		<>
			<SubpageHeader title="Join Protection">
				<p className="text-[17px] text-muted-foreground">
					Check new members as they join, and act when many join at once. What it
					does is logged in the Join protection log.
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

			<SettingSection label="Raids">
				<SettingBox
					title="Detect raids"
					description="Start raid mode when many members join at once."
					control={
						<Switch
							checked={settings.detect_raids}
							aria-label="Detect raids"
							onCheckedChange={checked =>
								change(joins => void (joins.detect_raids = checked))
							}
						/>
					}
					details={
						<Reveal isOpen={settings.detect_raids}>
							<Raids change={change} />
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
		<div className="mt-4 grid gap-5 border-t border-white/[0.06] pt-4">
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
 * When raid mode starts, how long it lasts, and what happens to raiders.
 */
function Raids({ change }: { readonly change: Change }) {
	const { draft } = useDraft();
	const settings = draft.join_protection;
	const lockdownChannels = draft.lockdown.lockdown_channels.length;

	return (
		<div className="mt-4 grid gap-5 border-t border-white/[0.06] pt-4">
			<Row
				title="Joins that start a raid"
				description="How many members must join at once."
			>
				<CountInput
					label="Joins that start a raid"
					value={settings.raid_join_threshold}
					minimum={2}
					maximum={1_000}
					onChange={value =>
						change(joins => void (joins.raid_join_threshold = value))
					}
				/>
			</Row>
			<Row title="Within" description="How far back joins are counted, up to 10 minutes.">
				<DelayInput
					label="Joins counted within"
					value={settings.raid_join_window_ms}
					maximum={600_000}
					onChange={value =>
						value !== null &&
						change(joins => void (joins.raid_join_window_ms = value))
					}
				/>
			</Row>
			<Row
				title="Raid mode lasts"
				description="Everyone who joins during it is treated as part of the raid."
			>
				<DelayInput
					label="Raid mode lasts"
					value={settings.raid_mode_duration_ms}
					minimum={60_000}
					maximum={DAY}
					onChange={value =>
						value !== null &&
						change(joins => void (joins.raid_mode_duration_ms = value))
					}
				/>
			</Row>
			<Outcome
				title="What happens to raiders"
				action={settings.raid_action}
				roles={settings.raid_roles}
				onAction={value => change(joins => void (joins.raid_action = value))}
				onRoles={roles => change(joins => void (joins.raid_roles = roles))}
			/>
			<Row
				title="Start a lockdown"
				description={
					lockdownChannels
						? `Lock the ${lockdownChannels === 1 ? "lockdown channel" : `${lockdownChannels} lockdown channels`} when raid mode starts, and unlock them when it ends.`
						: "Lock the lockdown channels when raid mode starts. None are set yet: pick them under Moderation › Lockdown."
				}
			>
				<Switch
					checked={settings.raid_lockdown}
					aria-label="Start a lockdown"
					onCheckedChange={checked =>
						change(joins => void (joins.raid_lockdown = checked))
					}
				/>
			</Row>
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
