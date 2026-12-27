import type { ReviewReminderConfig } from "@repaint/config";
import { useState, type ReactNode } from "react";
import { Reveal } from "@/components/message-editor/Parts";
import { ChannelSelect, EntityPicker } from "@/components/settings/Pickers";
import { DelayInput } from "@/components/settings/Inputs";
import { SettingBox, SettingSection } from "@/components/settings/Layout";
import { Switch } from "@/components/ui/Switch";
import { useDraft } from "@/lib/Draft";
import type { Channel } from "@/lib/Types";
import { pendingWebhook } from "@/lib/Logging";

/**
 * A setting with an on/off switch.
 */
export function SwitchBox({
	title,
	description,
	checked,
	onChange
}: {
	readonly title: string;
	readonly description?: ReactNode;
	readonly checked: boolean;
	readonly onChange: (checked: boolean) => void;
}) {
	return (
		<SettingBox
			title={title}
			description={description}
			control={<Switch checked={checked} aria-label={title} onCheckedChange={onChange} />}
		/>
	);
}

/**
 * A setting that lists roles, or members by ID.
 */
export function PickerBox({
	title,
	description,
	noun = "role",
	value,
	channels,
	maximum,
	onChange
}: {
	readonly title: string;
	readonly description?: ReactNode;
	readonly noun?: "role" | "user" | "channel";
	/** The channels to pick from, when not all of them. */
	readonly channels?: readonly Channel[];
	readonly value: readonly string[];
	readonly maximum?: number;
	readonly onChange: (value: string[]) => void;
}) {
	const { workspace } = useDraft();

	return (
		<SettingBox title={title} description={description}>
			<EntityPicker
				label={title}
				noun={noun}
				value={value}
				roles={workspace.roles}
				channels={channels ?? workspace.channels}
				maximum={maximum}
				onChange={onChange}
			/>
		</SettingBox>
	);
}

/**
 * What can be pinged for a new review besides roles. They're saved in the same list.
 */
const MASS_PINGS: readonly string[] = ["here", "everyone"];

/**
 * Picks out the roles from a list of who's pinged.
 *
 * @param value The saved list.
 * @returns The role IDs.
 */
export function pingedRoles(value: readonly string[]): string[] {
	return value.filter(entry => !MASS_PINGS.includes(entry));
}

/**
 * Changes which roles are pinged, keeping whether @here and @everyone are.
 *
 * @param value The saved list.
 * @param roles The roles to ping instead.
 * @returns The list to save.
 */
export function withPingedRoles(value: readonly string[], roles: readonly string[]): string[] {
	return [...value.filter(entry => MASS_PINGS.includes(entry)), ...roles];
}

/**
 * Whether @here and @everyone are pinged too.
 */
export function MassPingBoxes({
	value,
	onChange
}: {
	/** Everyone who's pinged, roles included. */
	readonly value: readonly string[];
	readonly onChange: (value: string[]) => void;
}) {
	const toggle = (entry: string, checked: boolean) => {
		const others = value.filter(other => other !== entry);

		onChange(checked ? [entry, ...others] : others);
	};

	return (
		<>
			<SwitchBox
				title="Also ping @here"
				checked={value.includes("here")}
				onChange={checked => toggle("here", checked)}
			/>
			<SwitchBox
				title="Also ping @everyone"
				checked={value.includes("everyone")}
				onChange={checked => toggle("everyone", checked)}
			/>
		</>
	);
}

/**
 * Where something is posted, usually for review. Saving makes a webhook in the channel picked.
 */
export function ReviewChannelBox({
	title,
	description,
	purpose = "be reviewed",
	warn,
	value,
	onChange
}: {
	readonly title: string;
	readonly description: ReactNode;
	/** What can't happen without a channel, worded to follow "nothing can". */
	readonly purpose?: string;
	/** Finds what's wrong with the channel picked, or null when nothing is. */
	readonly warn?: (channel: Channel) => string | null;
	readonly value: { readonly channel_id: string } | null;
	readonly onChange: (value: { channel_id: string; url: string } | null) => void;
}) {
	const { workspace } = useDraft();
	const channelId = value?.channel_id ?? "";
	const channel = workspace.channels.find(entry => entry.id === channelId);
	const warning = !channelId
		? `Nothing can ${purpose} until you pick a channel.`
		: channel
			? (warn?.(channel) ?? null)
			: `This channel was deleted. Pick another one, or nothing can ${purpose}.`;

	return (
		<SettingBox
			title={title}
			description={description}
			control={
				<ChannelSelect
					label={title}
					value={channelId}
					channels={workspace.channels}
					emptyLabel="Choose a channel"
					className="w-72 max-sm:w-56"
					onChange={next => onChange(next ? pendingWebhook(next) : null)}
				/>
			}
			details={
				<Reveal isOpen={warning !== null}>
					<p className="pt-2 text-[15px] text-warning">{warning}</p>
				</Reveal>
			}
		/>
	);
}

/**
 * Reminders for what's waiting to be reviewed: when the first comes, how often after, and who's
 * pinged.
 */
export function ReminderSection({
	noun,
	value,
	onChange
}: {
	/** What's being reviewed, such as "reports". */
	readonly noun: string;
	readonly value: ReviewReminderConfig;
	readonly onChange: (change: (reminder: ReviewReminderConfig) => void) => void;
}) {
	const { workspace } = useDraft();

	return (
		<SettingSection label="Reminders">
			<SettingBox
				title="Remind reviewers"
				description={`Post a reminder in the review channel while ${noun} wait.`}
				control={
					<Switch
						checked={value.enabled}
						aria-label="Remind reviewers"
						onCheckedChange={checked =>
							onChange(reminder => void (reminder.enabled = checked))
						}
					/>
				}
				details={
					<Reveal isOpen={value.enabled}>
						<div className="mt-4 grid gap-5 border-t border-border pt-4">
							<div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,15.5rem),1fr))] gap-5">
								<Labeled title="First reminder after">
									<DelayInput
										label="First reminder after"
										minimum={300_000}
										maximum={604_800_000}
										value={value.after_ms}
										onChange={delay =>
											onChange(
												reminder =>
													void (reminder.after_ms = delay!)
											)
										}
									/>
								</Labeled>
								<Labeled title="Then every">
									<DelayInput
										label="Repeat reminders every"
										minimum={900_000}
										maximum={604_800_000}
										value={value.repeat_ms}
										onChange={delay =>
											onChange(
												reminder =>
													void (reminder.repeat_ms = delay!)
											)
										}
									/>
								</Labeled>
							</div>
							<Labeled title="Ping these roles">
								<EntityPicker
									label="Roles pinged by reminders"
									noun="role"
									value={value.mention_roles}
									roles={workspace.roles}
									maximum={10}
									onChange={roles =>
										onChange(
											reminder =>
												void (reminder.mention_roles = roles)
										)
									}
								/>
							</Labeled>
						</div>
					</Reveal>
				}
			/>
		</SettingSection>
	);
}

/**
 * A small titled field inside a setting box.
 */
export function Labeled({
	title,
	description,
	children
}: {
	readonly title: string;
	readonly description?: ReactNode;
	readonly children: ReactNode;
}) {
	return (
		<div className="grid min-w-0 content-start gap-2">
			<span className="grid gap-0.5">
				<span className="text-[15.5px] font-semibold">{title}</span>
				{description ? (
					<span className="text-[14.5px] text-muted-foreground">{description}</span>
				) : null}
			</span>
			{children}
		</div>
	);
}

/**
 * A line of text. A required one that's emptied says so and keeps the saved text; an optional one
 * saves null when emptied.
 */
export function TextInput({
	label,
	value,
	placeholder,
	maxLength,
	isRequired = false,
	onChange
}: {
	readonly label: string;
	readonly value: string | null;
	readonly placeholder?: string;
	readonly maxLength: number;
	readonly isRequired?: boolean;
	readonly onChange: (value: string | null) => void;
}) {
	const [text, setText] = useState<string | null>(null);
	const isEmpty = isRequired && text !== null && !text.trim();

	return (
		<div className="grid gap-1.5">
			<input
				aria-label={label}
				aria-invalid={isEmpty ? true : undefined}
				value={text ?? value ?? ""}
				placeholder={placeholder}
				maxLength={maxLength}
				className="h-10 w-full rounded-sm bg-secondary px-3 text-[15.5px] outline-none placeholder:text-subtle focus-visible:ring-2 focus-visible:ring-ring aria-invalid:ring-2 aria-invalid:ring-destructive"
				onChange={event => {
					const next = event.target.value;

					setText(next);
					if (next.trim()) onChange(next);
					else if (!isRequired) onChange(null);
				}}
				onBlur={() => setText(null)}
			/>
			{isEmpty ? (
				<p
					role="alert"
					className="text-[15px] text-destructive duration-150 animate-in fade-in"
				>
					This can't be empty. Leaving keeps the last text.
				</p>
			) : null}
		</div>
	);
}
