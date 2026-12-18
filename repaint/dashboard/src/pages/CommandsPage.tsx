import { Link, useRouter } from "@tanstack/react-router";
import { useState } from "react";
import { CircleCheck, SquarePen, SquareTerminal, type LucideIcon } from "lucide-react";
import { PageHeader, SettingBox, SettingSection } from "@/components/settings/Layout";
import { TextChips } from "@/components/settings/Inputs";
import { Button } from "@/components/ui/Button";
import { Switch } from "@/components/ui/Switch";
import { useDraft } from "@/lib/Draft";
import { findPage } from "@/lib/Pages";
import { BuiltInCommands } from "@/pages/commands/BuiltInCommands";
import { CustomCommandEditor } from "@/pages/commands/CustomCommandEditor";
import { CustomCommands } from "@/pages/commands/CustomCommands";
import { PermissionSync } from "@/pages/commands/PermissionSync";

/**
 * Commands, or one of its subpages: built-in commands, custom commands, or one custom command.
 */
export function CommandsPage({ path }: { readonly path: readonly string[] }) {
	if (path[0] === "built-in") return <BuiltInCommands />;
	if (path[0] === "custom")
		return path[1] ? <CustomCommandEditor name={path[1]} /> : <CustomCommands />;

	return <CommandsHub />;
}

/**
 * How members start commands, and the way to each kind of command.
 */
function CommandsHub() {
	const { draft, update, workspace } = useDraft();
	const { lockedCommands } = workspace;
	const router = useRouter();
	// Kept only here, so it's gone once the page is left or loaded again.
	const [unlockNotice, setUnlockNotice] = useState<string | null>(null);
	const page = findPage("commands");
	const settings = draft.commands;

	if (!page) return null;

	return (
		<>
			{unlockNotice ? (
				<p
					role="status"
					className="mb-6 flex animate-in items-start gap-3 rounded-[10px] bg-card px-5 py-4 text-base duration-300 ease-out-quint fade-in slide-in-from-top-2"
				>
					<CircleCheck
						aria-hidden="true"
						className="mt-0.5 size-5 shrink-0 text-success"
					/>
					{unlockNotice}
				</p>
			) : null}
			<PageHeader icon={page.icon} title={page.title} />
			{lockedCommands ? (
				<PermissionSync
					workspace={workspace}
					commands={lockedCommands}
					onUnlocked={async notice => {
						await router.invalidate();
						setUnlockNotice(notice);
					}}
				/>
			) : null}

			<div inert={lockedCommands !== null} className="transition-opacity inert:opacity-40">
				<nav
					aria-label="Commands"
					className="mb-7 grid grid-cols-2 gap-2 max-md:grid-cols-1"
				>
					<CommandsCard
						path="built-in"
						icon={SquareTerminal}
						title="Built-in commands"
						description="Turn Repaint's own commands on or off, and change their aliases and replies."
						action="Configure"
					/>
					<CommandsCard
						path="custom"
						icon={SquarePen}
						title="Custom commands"
						description="Build your own commands from steps, and the tables they look values up in."
						action="View commands"
					/>
				</nav>

				<SettingSection label="Input & output">
					<SettingBox
						title="Prefixes"
						description="What members type before a command's name."
					>
						<TextChips
							label="Prefixes"
							placeholder="Add a prefix"
							value={settings.prefixes}
							onChange={prefixes =>
								update(config => void (config.commands.prefixes = prefixes))
							}
						/>
					</SettingBox>
					<SettingBox
						title="Mentioning Repaint runs commands"
						description="Members can start a command with @Repaint instead of a prefix."
						control={
							<Switch
								checked={!settings.disable_mention_prefix}
								aria-label="Mentioning Repaint runs commands"
								onCheckedChange={checked =>
									update(
										config =>
											void (config.commands.disable_mention_prefix =
												!checked)
									)
								}
							/>
						}
					/>
					<SettingBox
						title="Reply ephemerally"
						description="Only the user that ran the command can see it's output."
						control={
							<Switch
								checked={settings.ephemeral}
								aria-label="Reply ephemerally"
								onCheckedChange={checked =>
									update(
										config =>
											void (config.commands.ephemeral = checked)
									)
								}
							/>
						}
					/>
				</SettingSection>
			</div>
		</>
	);
}

/**
 * A large card for one of Commands' subpages: what it holds, and a button that opens it.
 */
function CommandsCard({
	path,
	icon: Icon,
	title,
	description,
	action
}: {
	readonly path: string;
	readonly icon: LucideIcon;
	readonly title: string;
	readonly description: string;
	readonly action: string;
}) {
	const { workspace } = useDraft();

	return (
		<div className="flex flex-col items-start rounded-[10px] bg-card px-6 py-5">
			<Icon aria-hidden="true" className="size-7 text-white" />
			<h2 className="mt-3 text-[22px] font-semibold tracking-[-0.01em]">{title}</h2>
			<p className="mt-1 mb-5 text-base text-muted-foreground">{description}</p>
			<Button asChild variant="secondary" className="mt-auto rounded-[6px]">
				<Link
					to="/$guildId/$page/$"
					params={{ guildId: workspace.server.id, page: "commands", _splat: path }}
					resetScroll={false}
				>
					{action}
				</Link>
			</Button>
		</div>
	);
}
