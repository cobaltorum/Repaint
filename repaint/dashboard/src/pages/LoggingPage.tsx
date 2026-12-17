import { useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { MaximumLogChannels } from "@repaint/config/logging";
import type { DashboardBotError } from "@repaint/dashboard-contracts";
import { ChevronDown, ChevronRight, MessageSquareText, TriangleAlert } from "lucide-react";
import { useEffect, useState } from "react";
import { Reveal } from "@/components/message-editor/Parts";
import { EntityPicker, POSTABLE } from "@/components/settings/Pickers";
import { PageHeader, SettingSection } from "@/components/settings/Layout";
import { Checkbox } from "@/components/ui/Checkbox";
import { Switch } from "@/components/ui/Switch";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuTrigger
} from "@/components/ui/DropdownMenu";
import { useDraft } from "@/lib/Draft";
import { timeAgo } from "@/lib/Errors";
import {
	IGNORE_LABELS,
	LOG_SECTIONS,
	describe,
	failuresByCategory,
	pendingWebhook,
	type CategorySettings,
	type IgnoreList,
	type LogCategory,
	type LogCategoryInfo
} from "@/lib/Logging";
import { findPage } from "@/lib/Pages";
import { cn } from "@/lib/Utils";
import { loadErrors } from "@/server/Settings";

const ALL_CATEGORIES = LOG_SECTIONS.flatMap(section => section.categories);

/**
 * Where each kind of server activity is logged, what's left out, and the messages it uses.
 */
export function LoggingPage() {
	const { workspace, draft, update } = useDraft();
	const page = findPage("logging");
	const getErrors = useServerFn(loadErrors);
	const guildId = workspace.server.id;
	const [failures, setFailures] = useState<
		ReadonlyMap<LogCategory, readonly DashboardBotError[]>
	>(new Map());

	// The error log says which channels Repaint couldn't post in, so their cards can warn.
	useEffect(() => {
		let isCurrent = true;

		getErrors({ data: { guildId } }).then(
			result => isCurrent && setFailures(failuresByCategory(result.entries)),
			() => undefined
		);

		return () => {
			isCurrent = false;
		};
	}, [getErrors, guildId]);

	if (!page) return null;

	const logging = draft.logging as unknown as Record<LogCategory, CategorySettings>;
	const active = ALL_CATEGORIES.filter(category => logging[category.key].webhooks.length).length;

	return (
		<>
			<PageHeader
				icon={page.icon}
				title={page.title}
				description={
					active
						? `${active} of ${ALL_CATEGORIES.length} kinds of activity are logged. Pick up to ${MaximumLogChannels} channels for each kind you want to keep a record of.`
						: `Nothing is logged yet. Pick up to ${MaximumLogChannels} channels for each kind of activity you want to keep a record of.`
				}
			/>

			{LOG_SECTIONS.map(section => (
				<SettingSection key={section.label} label={section.label}>
					<div className="grid grid-cols-[minmax(0,1fr)] gap-2">
						{section.categories.map(category => (
							<LogCard
								key={category.key}
								info={category}
								settings={logging[category.key]}
								failures={failures.get(category.key) ?? []}
								onChange={change =>
									update(config =>
										change(
											(
												config.logging as unknown as Record<
													LogCategory,
													CategorySettings
												>
											)[category.key]
										)
									)
								}
							/>
						))}
					</div>
				</SettingSection>
			))}
		</>
	);
}

function LogCard({
	info,
	settings,
	failures,
	onChange
}: {
	readonly info: LogCategoryInfo;
	readonly settings: CategorySettings;
	readonly failures: readonly DashboardBotError[];
	readonly onChange: (change: (settings: CategorySettings) => void) => void;
}) {
	const { workspace } = useDraft();
	const navigate = useNavigate();
	const [isOpen, setOpen] = useState(false);
	const channelIds = settings.webhooks.map(webhook => webhook.channel_id);
	const nameOf = (channelId: string) =>
		workspace.channels.find(entry => entry.id === channelId)?.name;
	const isDeleted = channelIds.some(channelId => nameOf(channelId) === undefined);
	// Only failures in the channels it uses now; an old channel's problems don't matter any more.
	const failure = failures.find(
		entry => !entry.channelId || channelIds.includes(entry.channelId)
	);
	const failedName = failure?.channelId ? nameOf(failure.channelId) : undefined;
	const events = settings.events ?? [];
	const hasMore =
		info.events.length > 0 || info.ignores.length > 0 || Boolean(info.switches?.length);
	const summary = describe(info, settings);
	const go = (page: string, search: Record<string, string> = {}) =>
		void navigate({
			to: "/$guildId/$page",
			params: { guildId: workspace.server.id, page },
			search,
			resetScroll: false
		});

	return (
		<div className="rounded-[10px] bg-card">
			<div className="grid gap-3 px-5 py-4">
				<div className="grid min-w-0 gap-0.5">
					<span className="text-[17px] font-semibold">{info.title}</span>
					<span className="text-[15px] text-muted-foreground">
						{info.description}
					</span>
				</div>
				<EntityPicker
					label={`${info.title} channels`}
					noun="channel"
					value={channelIds}
					channels={workspace.channels.filter(
						channel =>
							POSTABLE.has(channel.type) || channelIds.includes(channel.id)
					)}
					maximum={MaximumLogChannels}
					emptyLabel="Not logging"
					onChange={next =>
						onChange(entry => void (entry.webhooks = next.map(pendingWebhook)))
					}
				/>
			</div>

			<Reveal isOpen={isDeleted || Boolean(failure && channelIds.length)}>
				<div className="mx-5 mb-4 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-[8px] bg-destructive/10 px-4 py-3 text-[15px]">
					<TriangleAlert
						aria-hidden="true"
						className="size-[18px] shrink-0 text-destructive"
					/>
					<span className="min-w-0 flex-1">
						{isDeleted
							? "A channel was deleted, so nothing gets logged there. Remove it or pick another one."
							: failure
								? `Repaint couldn't post ${failedName ? `in #${failedName}` : "here"} ${timeAgo(failure.lastSeenAt)}: ${failure.title.toLowerCase()}.`
								: null}
					</span>
					{!isDeleted && failure ? (
						<button
							type="button"
							className="font-medium text-foreground underline-offset-4 hover:underline"
							onClick={() => go("errors")}
						>
							See what to check
						</button>
					) : null}
				</div>
			</Reveal>

			{hasMore || info.messages.length ? (
				<div className="flex flex-wrap items-center gap-2 border-t border-white/[0.06] px-3 py-1.5">
					{hasMore ? (
						<button
							type="button"
							aria-expanded={isOpen}
							className="flex min-w-0 flex-1 basis-48 items-center gap-2 rounded-[6px] px-2 py-2 text-left text-[15px] text-muted-foreground transition-colors hover:text-foreground"
							onClick={() => setOpen(!isOpen)}
						>
							<ChevronRight
								aria-hidden="true"
								className={cn(
									"size-4 shrink-0 transition-transform duration-200 ease-out-quint",
									isOpen && "rotate-90"
								)}
							/>
							<span className="truncate">{summary}</span>
						</button>
					) : (
						<span className="flex-1" />
					)}
					{info.messages.length ? (
						<DropdownMenu>
							<DropdownMenuTrigger asChild>
								<button
									type="button"
									className="group flex items-center gap-2 rounded-[6px] px-3 py-2 text-[15px] text-muted-foreground transition-colors hover:bg-control-hover hover:text-foreground data-[state=open]:bg-control-hover data-[state=open]:text-foreground"
								>
									<MessageSquareText
										aria-hidden="true"
										className="size-4"
									/>
									Log messages
									<ChevronDown
										aria-hidden="true"
										className="size-4 transition-transform duration-200 group-data-[state=open]:rotate-180"
									/>
								</button>
							</DropdownMenuTrigger>
							<DropdownMenuContent align="end" className="min-w-52">
								<DropdownMenuLabel>Edit the message for</DropdownMenuLabel>
								{info.messages.map(([key, label]) => (
									<DropdownMenuItem
										key={key}
										className="py-2 text-[15px]"
										onSelect={() => go("responses", { open: key })}
									>
										{label}
									</DropdownMenuItem>
								))}
							</DropdownMenuContent>
						</DropdownMenu>
					) : null}
				</div>
			) : null}

			{hasMore ? (
				<Reveal isOpen={isOpen}>
					<div className="grid gap-5 border-t border-white/[0.06] px-5 py-4">
						{info.events.length ? (
							<div className="grid gap-2.5">
								<span className="text-[15px] font-semibold">
									What gets logged
								</span>
								<div className="flex flex-wrap gap-2">
									{info.events.map(([event, label]) => (
										<label
											key={event}
											className="flex h-10 cursor-pointer items-center gap-2.5 rounded-[6px] bg-secondary px-3.5 text-[15px] transition-colors hover:bg-control-hover"
										>
											<Checkbox
												checked={events.includes(event)}
												onCheckedChange={checked =>
													onChange(entry => {
														const next = new Set(
															entry.events ?? []
														);

														if (checked) next.add(event);
														else next.delete(event);
														entry.events = info.events
															.map(([name]) => name)
															.filter(name =>
																next.has(name)
															);
													})
												}
											/>
											{label}
										</label>
									))}
								</div>
								<Reveal isOpen={!events.length}>
									<p className="text-[14.5px] text-warning">
										With nothing ticked, this category logs nothing.
									</p>
								</Reveal>
							</div>
						) : null}
						{info.switches?.map(entry => (
							<label
								key={entry.key}
								className="flex cursor-pointer items-center justify-between gap-5"
							>
								<span className="grid gap-0.5">
									<span className="text-[15px] font-semibold">
										{entry.title}
									</span>
									<span className="text-[14.5px] text-muted-foreground">
										{entry.description}
									</span>
								</span>
								<Switch
									checked={settings[entry.key] ?? false}
									aria-label={entry.title}
									onCheckedChange={checked =>
										onChange(
											settings =>
												void (settings[entry.key] = checked)
										)
									}
								/>
							</label>
						))}
						{info.ignores.map(list => (
							<IgnoreField
								key={list}
								list={list}
								value={settings[list] ?? []}
								onChange={next =>
									onChange(entry => void (entry[list] = next))
								}
							/>
						))}
					</div>
				</Reveal>
			) : null}
		</div>
	);
}

function IgnoreField({
	list,
	value,
	onChange
}: {
	readonly list: IgnoreList;
	readonly value: readonly string[];
	readonly onChange: (value: string[]) => void;
}) {
	const { workspace } = useDraft();
	const noun =
		list === "ignored_channels" ? "channel" : list === "ignored_users" ? "user" : "role";

	return (
		<div className="grid gap-2">
			<span className="grid gap-0.5">
				<span className="text-[15px] font-semibold">{IGNORE_LABELS[list]}</span>
				<span className="text-[14.5px] text-muted-foreground">
					{list === "ignored_channels"
						? "Ignoring a category ignores every channel and thread in it."
						: list === "ignored_users"
							? "Add members by their Discord ID."
							: "Members with any of these roles aren't logged."}
				</span>
			</span>
			<EntityPicker
				label={IGNORE_LABELS[list]}
				noun={noun}
				value={value}
				roles={workspace.roles}
				channels={workspace.channels}
				maximum={500}
				onChange={onChange}
			/>
		</div>
	);
}
