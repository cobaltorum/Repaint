import { CircleHelp, ChevronRight, ArrowRight, type LucideIcon } from "lucide-react";
import { Fragment, useState, type ReactNode } from "react";
import { Link, useParams } from "@tanstack/react-router";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/Tooltip";
import { findPage } from "@/lib/Pages";
import { cn } from "@/lib/Utils";
import { Button } from "@/components/ui/Button";
import { useDraft } from "@/lib/Draft";
import type { CaseSearch } from "@/lib/ModerationDashboard";
import { Switch } from "@/components/ui/Switch";

/**
 * A ? beside a label that explains it in a tooltip.
 */
export function HelpTip({
	label,
	children
}: {
	readonly label: string;
	readonly children: ReactNode;
}) {
	const [isOpen, setOpen] = useState(false);

	return (
		<Tooltip open={isOpen} onOpenChange={setOpen}>
			<TooltipTrigger asChild>
				<button
					type="button"
					aria-label={`About ${label.toLowerCase()}`}
					className="relative grid size-6 place-items-center rounded-full text-subtle transition-colors hover:text-foreground pointer-coarse:after:absolute pointer-coarse:after:-inset-2.5"
					// Tooltips ignore touch and close on a click, so a tap opens this itself.
					onClick={event => {
						event.preventDefault();
						setOpen(true);
					}}
				>
					<CircleHelp className="size-[17px]" />
				</button>
			</TooltipTrigger>
			<TooltipContent
				side="top"
				sideOffset={6}
				align="start"
				collisionPadding={12}
				className="max-w-[min(24rem,calc(100vw-24px))] px-3.5 py-2.5 text-left text-[14.5px] leading-snug font-normal tracking-normal text-pretty normal-case"
			>
				{children}
			</TooltipContent>
		</Tooltip>
	);
}

/**
 * A page's heading: its white icon and title.
 */
export function PageHeader({
	icon: Icon,
	title,
	description
}: {
	readonly icon: LucideIcon;
	readonly title: string;
	readonly description?: string;
}) {
	return (
		<header className="mb-8">
			<div className="flex items-center gap-3">
				<Icon className="size-8 shrink-0 text-white" aria-hidden="true" />
				<h1 className="text-4xl font-bold tracking-tight">{title}</h1>
			</div>
			{description ? (
				<p className="mt-2 max-w-3xl text-base text-muted-foreground">{description}</p>
			) : null}
		</header>
	);
}

/**
 * A subpage's heading as a trail: the page's icon, then the page and any parent subpages as muted
 * links, then this subpage, such as Commands › Custom › softban. Actions sit on the right.
 */
export function SubpageHeader({
	title,
	parents = [],
	actions,
	children
}: {
	readonly title: string;
	/** Subpages between the page and this one, with their addresses after the page. */
	readonly parents?: readonly { readonly label: string; readonly path: string }[];
	readonly actions?: ReactNode;
	/** Content under the heading, such as a description. */
	readonly children?: ReactNode;
}) {
	const { guildId = "", page = "" } = useParams({ strict: false });
	const settingsPage = findPage(page);
	// Short of a wide screen, the trail shrinks to a line above the title, which gets a line of its own.
	const crumbClass =
		"rounded-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring outline-none max-xl:py-2 max-xl:text-[17px] max-xl:font-semibold max-xl:tracking-normal";
	// There, the last one would point at the end of the line.
	const separator = (isLast: boolean) => (
		<ChevronRight
			aria-hidden="true"
			className={cn(
				"size-7 shrink-0 self-center text-subtle max-xl:size-5",
				isLast && "max-xl:hidden"
			)}
		/>
	);

	return (
		<header className="mb-8">
			<div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
				<nav aria-label="Breadcrumb" className="min-w-0">
					<h1 className="flex flex-wrap items-center gap-x-2 gap-y-1 text-4xl font-bold tracking-tight">
						{settingsPage ? (
							<>
								<settingsPage.icon
									aria-hidden="true"
									className="mr-1 size-8 shrink-0 text-white max-xl:size-5"
								/>
								<Link
									to="/$guildId/$page"
									params={{ guildId, page }}
									resetScroll={false}
									className={crumbClass}
								>
									{settingsPage.title}
								</Link>
								{separator(!parents.length)}
							</>
						) : null}
						{parents.map((parent, index) => (
							<Fragment key={parent.path}>
								<Link
									to="/$guildId/$page/$"
									params={{ guildId, page, _splat: parent.path }}
									resetScroll={false}
									className={crumbClass}
								>
									{parent.label}
								</Link>
								{separator(index === parents.length - 1)}
							</Fragment>
						))}
						<span
							aria-current="page"
							className="min-w-0 break-words max-xl:basis-full max-xl:leading-[1.15] max-sm:text-[32px]"
						>
							{title}
						</span>
					</h1>
				</nav>
				{actions ? (
					<div className="flex flex-wrap items-center gap-2">{actions}</div>
				) : null}
			</div>
			{children ? <div className="mt-2">{children}</div> : null}
		</header>
	);
}

/**
 * A group of settings under a label. Each setting is its own box; nothing contains them.
 */
export function SettingSection({
	label,
	help,
	note,
	children
}: {
	readonly label?: string;
	/** How the group works, shown from a ? beside its label. */
	readonly help?: ReactNode;
	/** A quiet line under the group. */
	readonly note?: ReactNode;
	readonly children: ReactNode;
}) {
	return (
		<section className="mb-10">
			{label ? (
				<h2 className="mb-3 ml-1 flex items-center gap-1.5 text-[17px] font-bold tracking-[-0.01em] text-muted-foreground">
					{label}
					{help ? <HelpTip label={label}>{help}</HelpTip> : null}
				</h2>
			) : null}
			<div className="flex flex-col gap-3">{children}</div>
			{note ? <p className="mt-2 ml-1 text-sm text-subtle">{note}</p> : null}
		</section>
	);
}

/**
 * One setting in its own rounded box: what it's called and does, and its control. A control that
 * needs room, such as a list of roles, sits under the text instead of beside it.
 */
export function SettingBox({
	title,
	description,
	control,
	children,
	details,
	className
}: {
	readonly title: string;
	readonly description?: ReactNode;
	/** The control beside the text. */
	readonly control?: ReactNode;
	/** Content under the text. */
	readonly children?: ReactNode;
	/** Content under the whole row, control included, so it can grow without moving the control. */
	readonly details?: ReactNode;
	readonly className?: string;
}) {
	return (
		// The settings search finds a row by its title.
		<div data-setting={title} className={cn("rounded-lg bg-card px-5 py-4", className)}>
			{/* On phones a wide control, such as a picker, drops under the text. */}
			<div className="flex items-center gap-x-5 gap-y-3 max-sm:flex-wrap">
				<div className="grid min-w-0 flex-1 gap-0.5 max-sm:basis-44">
					<span className="text-lg font-semibold tracking-[-0.01em]">{title}</span>
					{description ? (
						<span className="text-[15.5px] text-muted-foreground">
							{description}
						</span>
					) : null}
					{children ? <div className="mt-2.5">{children}</div> : null}
				</div>
				{control}
			</div>
			{details}
		</div>
	);
}

/**
 * Floats up while the draft has changes, with Discard and Save.
 */
export function SaveBar() {
	const { isDirty, isSaving, save, discard } = useDraft();

	return (
		<div
			role="status"
			data-slot="save-bar"
			aria-hidden={!isDirty}
			className={cn(
				"fixed bottom-[max(1.5rem,env(safe-area-inset-bottom))] max-lg:bottom-[calc(var(--phone-bar)+0.75rem)] left-1/2 z-30 flex items-center gap-3.5 rounded-lg bg-popover py-2.5 pr-2.5 pl-5 sm:w-max text-[15.5px] font-semibold shadow-sheet transition-[translate,opacity] duration-300 ease-out-quint max-sm:inset-x-3 max-sm:translate-x-0 max-sm:gap-2 max-sm:pl-4 max-[379px]:pl-2.5",
				isDirty
					? "-translate-x-1/2 translate-y-0 opacity-100"
					: "pointer-events-none -translate-x-1/2 translate-y-[140%] opacity-0 max-lg:translate-y-1/2"
			)}
		>
			<span className="min-w-0 flex-1 max-[379px]:sr-only">
				<span className="sm:hidden">Unsaved changes</span>
				<span className="max-sm:hidden">You have unsaved changes</span>
			</span>
			<Button
				variant="secondary"
				onClick={discard}
				disabled={isSaving}
				tabIndex={isDirty ? 0 : -1}
				className="max-[379px]:flex-1"
			>
				Discard
			</Button>
			<Button
				onClick={() => void save()}
				disabled={isSaving}
				tabIndex={isDirty ? 0 : -1}
				className="max-[379px]:flex-1"
			>
				{isSaving ? (
					"Saving…"
				) : (
					<span>
						Save<span className="max-sm:hidden"> changes</span>
					</span>
				)}
			</Button>
		</div>
	);
}

/**
 * Jumps from a server's settings to one of its moderation dashboard's pages, in the link blue with an
 * arrow, so it reads as leaving settings rather than as another setting.
 */
export function ModerationLink({
	page,
	search = {},
	className,
	children
}: {
	readonly page: "overview" | "queue" | "cases" | "statistics" | "audit";
	/** The Queue's or Cases' filters. */
	readonly search?: CaseSearch;
	readonly className?: string;
	readonly children: ReactNode;
}) {
	const { guildId = "" } = useParams({ strict: false });
	const { canModerate } = useDraft().workspace;
	const look = cn(
		"group relative inline-flex items-center gap-1.5 text-[15.5px] font-semibold text-lilac pointer-coarse:after:absolute pointer-coarse:after:-inset-2 transition-colors duration-150 hover:text-[#c9cdfb]",
		className
	);
	const content = (
		<>
			{children}
			<ArrowRight
				aria-hidden="true"
				className="size-4 shrink-0 transition-transform duration-150 group-hover:translate-x-0.5"
			/>
		</>
	);

	// Developer mode opens settings alone, so the link would lead nowhere.
	if (!canModerate) return null;

	return page === "queue" || page === "cases" ? (
		<Link
			to="/moderation/$guildId/$view"
			params={{ guildId, view: page }}
			search={search}
			className={look}
		>
			{content}
		</Link>
	) : page === "statistics" ? (
		<Link
			to="/moderation/$guildId/statistics"
			params={{ guildId }}
			search={{}}
			className={look}
		>
			{content}
		</Link>
	) : page === "audit" ? (
		<Link to="/moderation/$guildId/audit" params={{ guildId }} search={{}} className={look}>
			{content}
		</Link>
	) : (
		<Link to="/moderation/$guildId" params={{ guildId }} className={look}>
			{content}
		</Link>
	);
}

/**
 * A row on a module's hub that opens one of its subpages: what it is, where it stands, and a
 * switch for features that turn off.
 */
export function FeatureRow({
	path,
	icon: Icon,
	title,
	status,
	isWarning = false,
	queue = null,
	isFull = false,
	queueShow,
	enabled,
	onEnabled
}: {
	readonly path: string;
	readonly icon: LucideIcon;
	readonly title: string;
	readonly status: string;
	readonly isWarning?: boolean;
	/** How many items wait for review, such as "3 open". */
	readonly queue?: string | null;
	/** Whether the queue is at its plan limit. */
	readonly isFull?: boolean;
	/** Which of the moderation dashboard's Queue the count opens, filtered to these items. */
	readonly queueShow?: CaseSearch["show"];
	readonly enabled?: boolean;
	readonly onEnabled?: (checked: boolean) => void;
}) {
	const { guildId = "", page = "" } = useParams({ strict: false });

	return (
		<div className="group relative flex items-center gap-4 rounded-lg bg-card px-5 py-4 transition-colors has-[a:hover]:bg-control-hover/40">
			<Icon aria-hidden="true" className="size-[22px] shrink-0 text-white" />
			{/* On phones the count drops under the text, which needs the width. */}
			<div className="flex min-w-0 flex-1 items-center gap-4 max-sm:flex-col max-sm:items-start max-sm:gap-2.5">
				<span className="grid min-w-0 flex-1 gap-0.5">
					<Link
						to="/$guildId/$page/$"
						params={{ guildId, page, _splat: path }}
						resetScroll={false}
						// Covers the whole row, so it all opens the page; the switch sits above it.
						className="text-lg font-semibold tracking-[-0.01em] outline-none after:absolute after:inset-0 after:rounded-lg focus-visible:after:ring-2 focus-visible:after:ring-ring"
					>
						{title}
					</Link>
					<span
						className={
							isWarning
								? "text-[15.5px] text-warning"
								: "text-[15.5px] text-muted-foreground"
						}
					>
						{status}
					</span>
				</span>
				{queue ? (
					<Link
						to="/moderation/$guildId/$view"
						params={{ guildId, view: "queue" }}
						search={{ show: queueShow }}
						title="Review them in the moderation dashboard"
						// Sits above the row's own link, so the count opens the Queue instead.
						className={cn(
							"relative z-10 shrink-0 rounded-full px-3 py-1 pointer-coarse:after:absolute pointer-coarse:after:-inset-1.5 text-[15px] font-medium tabular-nums transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
							isFull
								? "bg-warning/15 text-warning hover:bg-warning/25"
								: "bg-white/[0.06] text-foreground hover:bg-white/[0.12]"
						)}
					>
						{queue}
					</Link>
				) : null}
			</div>
			{onEnabled ? (
				<Switch
					checked={enabled}
					aria-label={`${title} on`}
					className="relative z-10"
					onCheckedChange={onEnabled}
				/>
			) : null}
			<ChevronRight
				aria-hidden="true"
				className="size-5 shrink-0 text-subtle transition-transform duration-200 group-has-[a:hover]:translate-x-0.5"
			/>
		</div>
	);
}
