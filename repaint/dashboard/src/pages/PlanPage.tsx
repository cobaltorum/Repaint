import type { RawGuildConfig } from "@repaint/config";
import {
	formatBytes,
	STORAGE_QUOTA_LIMITS,
	TIER_LIMITS,
	TIERS,
	tierLimit,
	type TierLimitKey,
	type StorageKind,
	type TierId
} from "@repaint/config/tiers";
import type { DashboardKeyPreview, DashboardTierGrant } from "@repaint/dashboard-contracts";
import { useRouter } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import {
	ChevronRight,
	Image,
	Info,
	KeyRound,
	MessagesSquare,
	ScrollText,
	ShieldAlert,
	TriangleAlert,
	type LucideIcon
} from "lucide-react";
import { useState, type ReactNode } from "react";
import { Reveal } from "@/components/message-editor/Parts";
import { DelayInput } from "@/components/settings/Inputs";
import { PageHeader, SettingSection } from "@/components/settings/Layout";
import { Button } from "@/components/ui/Button";
import {
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle
} from "@/components/ui/Dialog";
import { Switch } from "@/components/ui/Switch";
import { useDraft } from "@/lib/Draft";
import { undoKeys, useHistory } from "@/lib/History";
import { findPage } from "@/lib/Pages";
import { cn } from "@/lib/Utils";
import { InlineSetting, Select, SettingsCard } from "@/pages/commands/editor/Fields";
import { previewKey, redeemKey } from "@/server/Settings";

export type CleanupRule = RawGuildConfig["storage"]["cleanup"]["messages"];

const HOUR = 3_600_000;
const DAY = 86_400_000;

/**
 * Says which plan the server is on and until when, such as "Cozy Corner is on Paintbrush until
 * 25 December 2026."
 */
export function describePlan(
	serverName: string,
	tier: number,
	tierName: string,
	grants: readonly DashboardTierGrant[]
): string {
	const current = grants.filter(grant => grant.tier === tier);

	if (tier === 0) return `${serverName} is on ${tierName}, the free plan.`;
	if (!current.length) return `${serverName} is on ${tierName}.`;
	if (current.some(grant => grant.expiresAt === null))
		return `${serverName} is on ${tierName}, with no end date.`;

	const end = Math.max(...current.map(grant => Date.parse(grant.expiresAt!)));

	return `${serverName} is on ${tierName} until ${formatDate(end)}.`;
}

/** A date such as "25 December 2026". */
export function formatDate(time: number | string): string {
	return new Date(time).toLocaleDateString("en-GB", { dateStyle: "long" });
}

/**
 * What a key gives, such as "Paintbrush for 30 days" or "Paintbrush, with no end date".
 */
export function describeKey(preview: Pick<DashboardKeyPreview, "tierName" | "durationMs">): string {
	if (preview.durationMs === null) return `${preview.tierName}, with no end date`;

	return `${preview.tierName} for ${formatAge(preview.durationMs)}`;
}

/**
 * A length of time in its largest fitting unit, such as "5 days" or "3 hours".
 */
export function formatAge(ms: number): string {
	const [amount, unit] =
		ms >= DAY
			? [Math.round(ms / DAY), "day"]
			: ms >= HOUR
				? [Math.round(ms / HOUR), "hour"]
				: [Math.max(1, Math.round(ms / 60_000)), "minute"];

	return `${amount} ${unit}${amount === 1 ? "" : "s"}`;
}

/**
 * How full a store is: "full" when it's stopped saving, "cleaning" once its cleanup rule has
 * started, otherwise "ok".
 */
export function readStore(
	bytes: number | null,
	quota: number,
	rule: CleanupRule,
	isFull = false
): { readonly percent: number; readonly state: "ok" | "cleaning" | "full" } {
	const percent = bytes === null ? 0 : Math.min(100, (bytes / quota) * 100);

	return {
		percent,
		state:
			isFull || percent >= 100
				? "full"
				: rule.enabled && percent >= rule.trigger_percent
					? "cleaning"
					: "ok"
	};
}

/**
 * Whether a changed cleanup rule removes more than before: it starts sooner, cleans further,
 * reaches newer items, or may go past its age limit. Turning cleanup on doesn't count: that's the
 * normal state, which keeps the store working.
 */
export function deletesMore(current: CleanupRule, next: CleanupRule): boolean {
	if (!next.enabled || !current.enabled) return false;

	// Null is any age, the widest.
	const age = (rule: CleanupRule) => rule.older_than_ms ?? 0;

	return (
		next.target_percent < current.target_percent ||
		next.trigger_percent < current.trigger_percent ||
		age(next) < age(current) ||
		(next.bypass_overflow && !current.bypass_overflow)
	);
}

/**
 * A tier limit's value as people read it, such as "8 GB", "14 days" or "No limit".
 */
export function formatLimit(value: number, unit: string): string {
	if (!Number.isFinite(value)) return "No limit";
	if (unit === "bytes") return formatBytes(value);
	if (unit === "days") return `${value} ${value === 1 ? "day" : "days"}`;

	return value.toLocaleString("en-US");
}

/**
 * The limits worth comparing between plans, in groups. Names are the ones the pages use.
 */
export const PLAN_GROUPS: readonly {
	readonly title: string;
	readonly rows: readonly (readonly [TierLimitKey, string])[];
}[] = [
	{
		title: "Moderation",
		rows: [
			["automod_rules", "Auto Moderation rules"],
			["automod_name_rules", "Name rules"],
			["automod_messages", "Reusable Auto Moderation messages"],
			["open_message_reports", "Open message reports"],
			["pending_ban_requests", "Pending ban requests"],
			["quick_actions_per_member", "Quick actions per member, of each type"]
		]
	},
	{
		title: "Commands and highlights",
		rows: [
			["custom_commands", "Custom commands"],
			["custom_command_tables", "Command tables"],
			["custom_command_table_entries", "Entries per table"],
			["highlight_patterns", "Highlights per member"]
		]
	},
	{
		title: "AI Auto Moderation",
		rows: [
			["custom_signals", "Custom signals"],
			["detection_flows", "Detection flows"],
			["jev_scans_per_minute", "AI scans per minute"],
			["jev_scans_per_day", "AI scans per day"],
			["open_cases", "Open cases"],
			["case_age_days", "Open cases kept for"],
			["signal_retention_days", "Signals kept for"]
		]
	},
	{
		title: "Storage and history",
		rows: [
			["message_storage_bytes", "Message cache"],
			["message_age_days", "Messages kept for"],
			["transcript_storage_bytes", "Transcripts"],
			["transcript_retention_days", "Transcripts kept for"],
			["media_storage_bytes", "Transcript media"],
			["media_file_bytes", "Largest saved file"],
			["detection_storage_bytes", "AI Auto Moderation data"],
			["error_log_retention_days", "Error log kept for"],
			["audit_log_retention_days", "Audit log kept for"]
		]
	}
];

/** The stores, in the order they're shown, with what each holds. */
const STORES: Readonly<
	Record<
		StorageKind,
		{ readonly name: string; readonly icon: LucideIcon; readonly holds: string }
	>
> = {
	messages: {
		name: "Message cache",
		icon: MessagesSquare,
		holds: "Recent messages, so logs, search, purges, reports and transcripts can read them."
	},
	transcripts: {
		name: "Transcripts",
		icon: ScrollText,
		holds: "Saved copies of purged and deleted messages, for moderators to review."
	},
	media: {
		name: "Transcript media",
		icon: Image,
		holds: "Attachments saved with transcripts, so they keep working after Discord's links expire."
	},
	detection: {
		name: "AI Auto Moderation data",
		icon: ShieldAlert,
		holds: "The signals, cases and case history AI Auto Moderation keeps."
	}
};

const STORE_ORDER: readonly StorageKind[] = ["messages", "transcripts", "media", "detection"];

/** What stops working for a message once it's no longer cached. */
const MESSAGE_DEPENDENTS: readonly (readonly [string, string])[] = [
	["Deleted message logs", "can't show what the message said or held"],
	["Bulk delete logs", "can't show the purged messages"],
	["Edited message logs", "can't show the text before the edit"],
	["Reply references in logs", "can't show the message that was replied to"],
	["Message search", "doesn't find older messages"],
	["Purges on punishments and quick mutes", "don't find older messages to delete"],
	["Quick actions", "can't tell who wrote a message that was reacted to"],
	["Message reports", "can't show what the reported message replied to"],
	["Transcripts", "leave out messages that aren't cached"]
];

/** What AI Auto Moderation loses while its store is full. */
const DETECTION_DEPENDENTS: readonly (readonly [string, string])[] = [
	["New cases", "don't open, because new signals aren't saved"],
	["Open cases", "don't take in new signals, so they can't reach a higher level"],
	["Flow actions", "don't run for signals that weren't saved"]
];

const TRIGGER_PERCENTS = [50, 60, 70, 75, 80, 85, 90, 95, 99];
const TARGET_PERCENTS = [0, 10, 20, 30, 40, 50, 60, 70, 75, 80, 85, 90, 95];
const RETENTION_DAYS = [7, 14, 30, 60, 90, 180, 365];

/**
 * Plan & storage: the server's plan and where to redeem a key, how full each store is with its
 * cleanup in a dialog, and what each plan allows.
 */
export function PlanPage() {
	const page = findPage("plan");

	if (!page) return null;

	return (
		<>
			<PageHeader icon={page.icon} title={page.title} description={page.description} />
			<PlanCard />
			<SettingSection
				label="Storage"
				note="When a store fills up, it stops saving anything new until space is freed. A cleanup rule frees space before that."
			>
				{STORE_ORDER.map(kind => (
					<StoreRow key={kind} kind={kind} />
				))}
			</SettingSection>
			<SettingSection
				label="Compare plans"
				note={`When a plan ends, the server moves to ${TIERS[0].name}, the free plan. Anything over its limits is paused, never deleted.`}
			>
				<PlanTable />
			</SettingSection>
		</>
	);
}

/**
 * The plan the server is on, until when, and the way to change it.
 */
function PlanCard() {
	const { workspace } = useDraft();
	const tier = TIERS.find(entry => entry.id === workspace.tier) ?? TIERS[0];
	const [isRedeeming, setRedeeming] = useState(false);

	return (
		<section className="mb-7 flex items-center gap-5 rounded-lg bg-card px-6 py-5 max-sm:flex-col max-sm:items-start">
			<div className="grid min-w-0 flex-1 gap-1">
				<span className="text-[15px] font-semibold text-muted-foreground">
					Your plan
				</span>
				<span className="text-[34px] leading-none font-bold tracking-[-0.02em]">
					{tier.name}
				</span>
				<span className="mt-1 text-[15.5px] text-muted-foreground">
					{describePlan(
						workspace.server.name,
						tier.id,
						tier.name,
						workspace.plan.grants
					)}
				</span>
			</div>
			<Button
				variant={tier.id === TIERS.at(-1)!.id ? "secondary" : "default"}
				className="gap-2 rounded-md"
				onClick={() => setRedeeming(true)}
			>
				<KeyRound aria-hidden="true" className="size-4" />
				Redeem a key
			</Button>
			<RedeemDialog open={isRedeeming} onOpenChange={setRedeeming} />
		</section>
	);
}

/**
 * Takes a key, shows what it gives, then redeems it. A key is checked before it's used, so nobody
 * spends one on the wrong server by accident.
 */
function RedeemDialog({
	open,
	onOpenChange
}: {
	readonly open: boolean;
	readonly onOpenChange: (open: boolean) => void;
}) {
	const { workspace } = useDraft();
	const router = useRouter();
	const check = useServerFn(previewKey);
	const redeem = useServerFn(redeemKey);
	const [code, setCode] = useState("");
	const [preview, setPreview] = useState<DashboardKeyPreview | null>(null);
	const [done, setDone] = useState<string | null>(null);
	const [error, setError] = useState("");
	const [isBusy, setBusy] = useState(false);
	const [wasOpen, setWasOpen] = useState(false);

	// Each opening starts empty.
	if (open !== wasOpen) {
		setWasOpen(open);
		if (open) {
			setCode("");
			setPreview(null);
			setDone(null);
			setError("");
		}
	}

	const request = { guildId: workspace.server.id, csrfToken: workspace.csrfToken, code };
	const submit = async () => {
		if (!code.trim()) return setError("Enter a key.");

		setBusy(true);
		setError("");

		try {
			if (!preview) {
				const result = await check({ data: request });

				if (result.status === "invalid") setError(result.message);
				else setPreview(result.value);

				return;
			}

			const result = await redeem({ data: request });

			if (result.status === "invalid") return setError(result.message);

			setDone(
				result.value.expiresAt
					? `${workspace.server.name} is on ${result.value.tierName} until ${formatDate(result.value.expiresAt)}.`
					: `${workspace.server.name} is on ${result.value.tierName}, with no end date.`
			);
			// Picks up the new plan; the draft is kept.
			void router.invalidate();
		} catch (failure) {
			setError(
				failure instanceof Error ? failure.message : "Something went wrong. Try again."
			);
		} finally {
			setBusy(false);
		}
	};

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="gap-0 overflow-hidden rounded-lg border-0 bg-background p-0 shadow-sheet sm:max-w-lg">
				<DialogHeader className="gap-1 px-6 pt-6 max-sm:px-4 max-sm:pt-5 pb-5">
					<DialogTitle className="text-2xl font-bold tracking-tight">
						{done ? "Key redeemed" : "Redeem a key"}
					</DialogTitle>
					<DialogDescription className="text-[15.5px]">
						{done ??
							`It's applied to ${workspace.server.name}. You need Manage Server here.`}
					</DialogDescription>
				</DialogHeader>
				{done ? null : (
					<div className="flex flex-col gap-3 px-6 pb-6 max-sm:px-4">
						<input
							aria-label="Key"
							value={code}
							placeholder="REPAINT-XXXXX-XXXXX-XXXXX-XXXXX"
							spellCheck={false}
							autoComplete="off"
							disabled={preview !== null}
							className="h-11 w-full rounded-sm bg-secondary px-3 font-mono text-[15.5px] tracking-wide uppercase outline-none placeholder:text-subtle placeholder:normal-case focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-70"
							onChange={event => {
								setCode(event.target.value);
								setError("");
							}}
							onKeyDown={event => {
								if (event.key === "Enter") void submit();
							}}
						/>
						<Reveal isOpen={preview !== null} gap={12}>
							{preview ? (
								<div className="rounded-md bg-card px-4 py-3 text-[15.5px]">
									<span className="font-semibold">
										{describeKey(preview)}
									</span>
									{preview.currentTier >= preview.tier ? (
										<p className="mt-1 text-warning">
											This server is already on {preview.tierName}.
											The key adds its time, and takes over if the
											current plan ends first.
										</p>
									) : null}
								</div>
							) : null}
						</Reveal>
					</div>
				)}
				<div className="flex items-center gap-4 border-t border-border px-6 py-4 max-sm:flex-wrap max-sm:justify-end max-sm:gap-x-2.5 max-sm:gap-y-3 max-sm:px-4 max-sm:py-3">
					<p
						role={error ? "alert" : undefined}
						className="min-w-0 flex-1 text-[15px] text-destructive"
					>
						{error}
					</p>
					{done ? (
						<DialogClose asChild>
							<Button className="rounded-md">Done</Button>
						</DialogClose>
					) : (
						<>
							{preview ? (
								<Button
									variant="secondary"
									className="rounded-md"
									disabled={isBusy}
									onClick={() => setPreview(null)}
								>
									Change key
								</Button>
							) : (
								<DialogClose asChild>
									<Button variant="secondary" className="rounded-md">
										Cancel
									</Button>
								</DialogClose>
							)}
							<Button
								className="rounded-md"
								disabled={isBusy}
								onClick={() => void submit()}
							>
								{preview ? "Redeem key" : "Check key"}
							</Button>
						</>
					)}
				</div>
			</DialogContent>
		</Dialog>
	);
}

/**
 * Reads one store: how much it holds, its quota on the plan, and its state.
 */
function useStore(kind: StorageKind, rule: CleanupRule) {
	const { workspace } = useDraft();
	const usage = workspace.plan.storage[kind];
	const bytes = usage ? usage.bytes : null;
	const quota = tierLimit(STORAGE_QUOTA_LIMITS[kind], workspace.tier as TierId);
	const isFull = kind === "messages" && Boolean(workspace.plan.storage.messages?.isFull);

	return { bytes, quota, ...readStore(bytes, quota, rule, isFull) };
}

/**
 * The line under a store's meter: what it holds now, or why it's stopped.
 */
function describeStore(
	kind: StorageKind,
	state: "ok" | "cleaning" | "full",
	rule: CleanupRule,
	oldest: string | null | undefined
): string {
	if (state === "full")
		return kind === "messages"
			? "Storage is full. New messages aren't being cached."
			: "Storage is full. Nothing new is being saved here.";
	if (state === "cleaning") return `Cleanup is running, down to ${rule.target_percent}%.`;
	if (kind === "messages")
		return oldest
			? `Holding the last ${formatAge(Date.now() - Date.parse(oldest))} of messages.`
			: "No messages are cached yet.";

	return rule.enabled
		? `Cleans up at ${rule.trigger_percent}%, down to ${rule.target_percent}%.`
		: "No automatic cleanup.";
}

/**
 * One store as a row: its name, how full it is and its state. It opens the store's settings.
 */
function StoreRow({ kind }: { readonly kind: StorageKind }) {
	const { workspace, draft } = useDraft();
	const store = STORES[kind];
	const rule = draft.storage.cleanup[kind];
	const { bytes, quota, percent, state } = useStore(kind, rule);
	const [isOpen, setOpen] = useState(false);

	return (
		<>
			<button
				type="button"
				aria-haspopup="dialog"
				className="group grid gap-3 rounded-lg bg-card px-5 py-4 text-left transition-colors outline-none hover:bg-control-hover/40 focus-visible:ring-2 focus-visible:ring-ring"
				onClick={() => setOpen(true)}
			>
				<span className="flex items-center gap-3 max-sm:flex-wrap max-sm:gap-y-1">
					<store.icon aria-hidden="true" className="size-5 shrink-0 text-white" />
					<span className="min-w-0 flex-1 text-lg font-semibold tracking-[-0.01em] max-sm:basis-52">
						{store.name}
					</span>
					<span className="text-[15.5px] tabular-nums max-sm:order-1 max-sm:basis-full">
						{bytes === null ? (
							<span className="text-muted-foreground">Unavailable</span>
						) : (
							<>
								{formatBytes(bytes)}
								<span className="text-muted-foreground">
									{" "}
									of {formatBytes(quota)}
								</span>
							</>
						)}
					</span>
					<ChevronRight
						aria-hidden="true"
						className="size-[18px] text-subtle transition-transform group-hover:translate-x-0.5"
					/>
				</span>
				<Meter percent={percent} state={state} />
				<span
					className={cn(
						"text-[15px]",
						state === "full" ? "text-destructive" : "text-muted-foreground"
					)}
				>
					{bytes === null
						? "Couldn't reach this store. Try again in a moment."
						: describeStore(
								kind,
								state,
								rule,
								workspace.plan.storage.messages?.oldestCreatedAt
							)}
				</span>
			</button>
			<StoreDialog kind={kind} open={isOpen} onOpenChange={setOpen} />
		</>
	);
}

/**
 * A thin bar for how full a store is, in the warning color once cleanup starts and red when full.
 */
function Meter({ percent, state }: { readonly percent: number; readonly state: string }) {
	return (
		<span
			aria-hidden="true"
			className="block h-1.5 overflow-hidden rounded-full bg-secondary"
		>
			<span
				className={cn(
					"block h-full rounded-full transition-[width] duration-500 ease-out-quint",
					state === "full"
						? "bg-destructive"
						: state === "cleaning"
							? "bg-warning"
							: "bg-primary"
				)}
				// A sliver shows for any use at all.
				style={{ width: percent > 0 ? `max(${percent}%, 6px)` : 0 }}
			/>
		</span>
	);
}

/** What a store's dialog edits. */
interface StoreDraft {
	readonly rule: CleanupRule;
	readonly transcripts: RawGuildConfig["transcripts"];
}

/**
 * One store's usage and settings. Changes apply to the page's draft on Apply, and are saved with
 * the save bar. Changes that make message cleanup remove more say what that costs first.
 */
function StoreDialog({
	kind,
	open,
	onOpenChange
}: {
	readonly kind: StorageKind;
	readonly open: boolean;
	readonly onOpenChange: (open: boolean) => void;
}) {
	const { workspace, draft: config, update } = useDraft();
	const store = STORES[kind];
	const saved = config.storage.cleanup[kind];
	const history = useHistory<StoreDraft>({ rule: saved, transcripts: config.transcripts });
	const draft = history.value;
	const rule = draft.rule;
	const [wasOpen, setWasOpen] = useState(false);
	const { bytes, quota, percent, state } = useStore(kind, rule);
	const noun = kind === "messages" ? "messages" : kind === "detection" ? "closed cases" : kind;
	const isCostly = kind === "messages" && deletesMore(saved, rule);
	const isStopping =
		(kind === "messages" || kind === "detection") && saved.enabled && !rule.enabled;

	if (open !== wasOpen) {
		setWasOpen(open);
		if (open) history.reset({ rule: saved, transcripts: config.transcripts });
	}

	const setRule = (next: Partial<CleanupRule>) =>
		history.set(current => ({ ...current, rule: { ...current.rule, ...next } }));
	const apply = () => {
		update(next => {
			next.storage.cleanup[kind] = draft.rule;
			if (kind === "transcripts") next.transcripts = draft.transcripts;
		});
		onOpenChange(false);
	};

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent
				className="max-h-[calc(100dvh-min(4rem,8dvh))] grid-rows-[auto_minmax(0,1fr)_auto] gap-0 overflow-hidden rounded-lg border-0 bg-background p-0 shadow-sheet sm:max-w-2xl"
				onOpenAutoFocus={event => event.preventDefault()}
				onKeyDown={undoKeys(history)}
			>
				<DialogHeader className="gap-1 px-6 pt-6 max-sm:px-4 max-sm:pt-5 pb-5">
					<DialogTitle className="flex items-center gap-2.5 text-2xl font-bold tracking-tight">
						<store.icon aria-hidden="true" className="size-6 text-white" />
						{store.name}
					</DialogTitle>
					<DialogDescription className="text-[15.5px]">
						{store.holds}
					</DialogDescription>
				</DialogHeader>

				<div className="flex min-h-0 flex-col gap-3 overflow-y-auto px-6 pb-6 max-sm:px-4">
					<div className="grid gap-2.5 rounded-lg bg-card px-5 py-4">
						<div className="flex items-baseline gap-2 tabular-nums">
							<span className="text-[26px] font-bold tracking-[-0.02em]">
								{bytes === null ? "Unavailable" : formatBytes(bytes)}
							</span>
							<span className="text-[15.5px] text-muted-foreground">
								of {formatBytes(quota)}
							</span>
							<span className="ml-auto text-[15.5px] text-muted-foreground">
								{Math.round(percent)}%
							</span>
						</div>
						<Meter percent={percent} state={state} />
						{kind === "messages" ? (
							<span className="text-[15px] text-muted-foreground">
								Your plan keeps messages for up to{" "}
								{formatLimit(workspace.limits.message_age_days, "days")}.
							</span>
						) : null}
					</div>

					{kind === "messages" ? (
						<Callout
							tone={
								state === "full"
									? "danger"
									: rule.enabled
										? "info"
										: "warning"
							}
							title={
								state === "full"
									? "New messages aren't being cached."
									: "Cleanup keeps the cache working."
							}
							body={
								state === "full"
									? rule.enabled
										? "Cleanup couldn't make enough room. Let it remove messages of any age, or newer ones when needed, so new messages can be cached again."
										: "Logs, search, purges and the rest stop working for every new message until there's room. Turn on cleanup so Repaint can make room."
									: rule.enabled
										? "When storage gets full, Repaint removes the oldest messages so new ones keep being cached. A removed message can no longer be used by the features that read it."
										: `With cleanup off, once storage is full new messages stop being cached, and logs, search, purges and the rest stop working for them. Old messages aren't kept forever either: your plan keeps them for ${formatLimit(workspace.limits.message_age_days, "days")}.`
							}
							dependents={MESSAGE_DEPENDENTS}
							dependentsLabel="What can't use a message that isn't cached"
						/>
					) : kind === "detection" ? (
						<Callout
							tone={
								state === "full"
									? "danger"
									: rule.enabled
										? "info"
										: "warning"
							}
							title={
								state === "full"
									? "New signals aren't being saved."
									: "Cleanup keeps AI Auto Moderation working."
							}
							body={
								state === "full"
									? rule.enabled
										? "Cleanup couldn't make enough room. Let it remove closed cases of any age, or newer ones when needed. Open cases are never removed."
										: "New cases don't open and open cases stop updating until there's room. Turn on cleanup so Repaint can make room."
									: rule.enabled
										? "When storage gets full, Repaint removes expired signals and the oldest closed cases, so new signals keep being saved. Open cases are never removed."
										: `With cleanup off, once storage is full new signals stop being saved, so new cases don't open and open cases stop updating. Old signals aren't kept forever either: your plan keeps them for ${formatLimit(workspace.limits.signal_retention_days, "days")}.`
							}
							dependents={DETECTION_DEPENDENTS}
							dependentsLabel="What stops while signals can't be saved"
						/>
					) : state === "full" ? (
						<Callout
							tone="danger"
							title="Nothing new is being saved here."
							body="Turn on cleanup, or free space, to start saving again."
						/>
					) : null}

					{kind === "transcripts" ? (
						<TranscriptSettings
							value={draft.transcripts}
							cap={workspace.limits.transcript_retention_days}
							onChange={transcripts =>
								history.set(current => ({ ...current, transcripts }))
							}
						/>
					) : null}

					{kind === "media" ? (
						<SettingsCard>
							<InlineSetting
								label="Largest saved file"
								description="Bigger attachments keep only their Discord link, which stops working after a while."
							>
								<span className="text-[15.5px] tabular-nums">
									{formatBytes(workspace.limits.media_file_bytes)}
								</span>
							</InlineSetting>
						</SettingsCard>
					) : null}

					<SettingsCard>
						<div className="flex flex-col">
							<InlineSetting
								label="Clean up automatically"
								description={`Removes the oldest ${noun} when this store gets close to full.`}
							>
								<Switch
									checked={rule.enabled}
									aria-label="Clean up automatically"
									onCheckedChange={enabled => setRule({ enabled })}
								/>
							</InlineSetting>
							<Reveal isOpen={rule.enabled}>
								<div className="pt-3.5">
									<div className="grid gap-4 border-t border-border pt-4">
										<Sentence>
											<span>When it's</span>
											<Select
												label="Start cleanup at"
												value={String(rule.trigger_percent)}
												options={TRIGGER_PERCENTS.map(
													value => ({
														value: String(value),
														label: `${value}%`
													})
												)}
												className="w-24 min-w-0"
												onChange={value => {
													const trigger = Number(value);

													setRule({
														trigger_percent: trigger,
														// It must stay below where cleanup starts.
														target_percent: Math.min(
															rule.target_percent,
															TARGET_PERCENTS.filter(
																entry =>
																	entry < trigger
															).at(-1)!
														)
													});
												}}
											/>
											<span>full, clean down to</span>
											<Select
												label="Clean down to"
												value={String(rule.target_percent)}
												options={TARGET_PERCENTS.filter(
													value =>
														value < rule.trigger_percent
												).map(value => ({
													value: String(value),
													label: `${value}%`
												}))}
												className="w-24 min-w-0"
												onChange={value =>
													setRule({
														target_percent: Number(value)
													})
												}
											/>
										</Sentence>
										<Sentence>
											<span>Only remove {noun} older than</span>
											<DelayInput
												label={`Only remove ${noun} older than`}
												offLabel="Any age"
												minimum={3_600_000}
												maximum={365 * DAY}
												value={rule.older_than_ms}
												onChange={older_than_ms =>
													setRule(
														older_than_ms === null
															? {
																	older_than_ms,
																	bypass_overflow: false
																}
															: { older_than_ms }
													)
												}
											/>
										</Sentence>
										<Reveal isOpen={rule.older_than_ms !== null}>
											<label className="flex cursor-pointer items-center gap-4">
												<span className="grid flex-1 gap-0.5">
													<span className="text-[16px] font-semibold">
														Remove newer {noun} if that
														isn't enough
													</span>
													<span className="text-[15px] text-muted-foreground">
														Off, cleanup stops at the age
														limit, and the store can still
														fill up.
													</span>
												</span>
												<Switch
													checked={rule.bypass_overflow}
													aria-label={`Remove newer ${noun} if that isn't enough`}
													onCheckedChange={bypass_overflow =>
														setRule({ bypass_overflow })
													}
												/>
											</label>
										</Reveal>
									</div>
								</div>
							</Reveal>
						</div>
					</SettingsCard>
				</div>

				<div className="flex items-center gap-4 border-t border-border px-6 py-4 max-sm:flex-wrap max-sm:justify-end max-sm:gap-x-2.5 max-sm:gap-y-3 max-sm:px-4 max-sm:py-3">
					<p className="min-w-0 flex-1 text-[15px] text-muted-foreground max-sm:basis-full max-sm:empty:hidden">
						{isStopping
							? kind === "messages"
								? "New messages will stop being cached once storage is full."
								: "New signals will stop being saved once storage is full."
							: isCostly
								? "Cleanup will remove more old messages than before."
								: ""}
					</p>
					<DialogClose asChild>
						<Button variant="secondary" className="rounded-md">
							Cancel
						</Button>
					</DialogClose>
					<Button className="rounded-md" onClick={apply}>
						Apply
					</Button>
				</div>
			</DialogContent>
		</Dialog>
	);
}

/**
 * Whether transcripts are made, and how long they can be opened.
 */
function TranscriptSettings({
	value,
	cap,
	onChange
}: {
	readonly value: RawGuildConfig["transcripts"];
	/** The longest the plan keeps transcripts, in days. */
	readonly cap: number;
	readonly onChange: (value: RawGuildConfig["transcripts"]) => void;
}) {
	const isUnlimited = !Number.isFinite(cap);
	const NONE = "none";
	// Unset keeps them as long as the plan allows.
	const shown =
		value.retention_days === null
			? isUnlimited
				? NONE
				: String(cap)
			: String(value.retention_days);
	const days = RETENTION_DAYS.filter(entry => entry <= cap);

	return (
		<SettingsCard>
			<InlineSetting
				label="Create transcripts"
				description="Save the messages behind purges, quick actions, bulk deletes and searches, so moderators can review them later."
			>
				<Switch
					checked={value.enabled}
					aria-label="Create transcripts"
					onCheckedChange={enabled => onChange({ ...value, enabled })}
				/>
			</InlineSetting>
			<InlineSetting
				label="Keep them for"
				description={
					shown === NONE
						? "They stay until storage cleanup removes them."
						: isUnlimited
							? "How long a transcript can be opened."
							: `How long a transcript can be opened. Your plan allows up to ${cap} days.`
				}
			>
				<Select
					label="Keep transcripts for"
					value={shown}
					options={[
						...(value.retention_days !== null &&
						!days.includes(value.retention_days)
							? [...days, value.retention_days].sort((a, b) => a - b)
							: days
						).map(entry => ({ value: String(entry), label: `${entry} days` })),
						...(isUnlimited ? [{ value: NONE, label: "No time limit" }] : [])
					]}
					className="w-40 min-w-0"
					onChange={next =>
						onChange({
							...value,
							retention_days: next === NONE ? null : Number(next)
						})
					}
				/>
			</InlineSetting>
		</SettingsCard>
	);
}

/**
 * A warning or problem above a store's settings, with what it affects one click away.
 */
function Callout({
	tone,
	title,
	body,
	dependents,
	dependentsLabel = "What stops working"
}: {
	readonly tone: "info" | "warning" | "danger";
	readonly title: string;
	readonly body: string;
	readonly dependents?: readonly (readonly [string, string])[];
	readonly dependentsLabel?: string;
}) {
	const Icon = tone === "info" ? Info : TriangleAlert;
	const [isOpen, setOpen] = useState(false);

	return (
		<div
			role={tone === "danger" ? "alert" : "note"}
			className={cn(
				"flex gap-3 rounded-lg px-5 py-4",
				tone === "danger"
					? "bg-destructive/12"
					: tone === "warning"
						? "bg-warning/10"
						: "bg-card"
			)}
		>
			<Icon
				aria-hidden="true"
				className={cn(
					"mt-0.5 size-5 shrink-0",
					tone === "danger"
						? "text-destructive"
						: tone === "warning"
							? "text-warning"
							: "text-muted-foreground"
				)}
			/>
			<div className="grid min-w-0 flex-1 gap-1">
				<span className="text-[16px] font-semibold">{title}</span>
				<span className="text-[15px] text-muted-foreground">{body}</span>
				{dependents ? (
					<>
						<button
							type="button"
							aria-expanded={isOpen}
							className="mt-1 flex w-fit items-center gap-1.5 rounded-sm text-left text-[15px] font-semibold text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
							onClick={() => setOpen(!isOpen)}
						>
							<ChevronRight
								aria-hidden="true"
								className={cn(
									"size-4 transition-transform duration-200",
									isOpen && "rotate-90"
								)}
							/>
							{dependentsLabel}
						</button>
						<Reveal isOpen={isOpen}>
							<ul className="grid gap-1.5 pt-2 text-[15px]">
								{dependents.map(([feature, effect]) => (
									<li key={feature}>
										<span className="font-semibold">{feature}</span>{" "}
										<span className="text-muted-foreground">
											{effect}.
										</span>
									</li>
								))}
							</ul>
						</Reveal>
					</>
				) : null}
			</div>
		</div>
	);
}

/** Controls and words in a line that wraps like text. */
function Sentence({ children }: { readonly children: ReactNode }) {
	return (
		<div className="flex flex-wrap items-center gap-x-2.5 gap-y-2 text-[16px]">
			{children}
		</div>
	);
}

/**
 * Every plan side by side, the server's own marked.
 */
function PlanTable() {
	const { workspace } = useDraft();

	return (
		<div className="overflow-x-auto rounded-lg bg-card">
			<table className="w-full sm:min-w-[520px] border-collapse text-[15.5px]">
				<thead>
					<tr>
						<th className="px-3 pt-4 pb-3 text-left sm:px-5 font-normal text-muted-foreground">
							<span className="sr-only">Limit</span>
						</th>
						{TIERS.map(tier => (
							<th
								key={tier.id}
								scope="col"
								className={cn(
									"px-3 pt-4 sm:w-36 sm:px-5 pb-3 text-right text-lg font-bold",
									tier.id === workspace.tier && "bg-primary/10"
								)}
							>
								{tier.name}
								{/* The other columns keep the line, so the names line up. */}
								<span className="block text-[13.5px] font-semibold text-lilac">
									{tier.id === workspace.tier
										? "Your plan"
										: tier.id === TIERS[0].id
											? "Free"
											: " "}
								</span>
							</th>
						))}
					</tr>
				</thead>
				{PLAN_GROUPS.map(group => (
					<tbody key={group.title}>
						<tr>
							<th
								colSpan={TIERS.length + 1}
								scope="colgroup"
								className="border-t border-border px-3 pt-4 pb-1.5 text-left sm:px-5 text-[15px] font-bold text-muted-foreground"
							>
								{group.title}
							</th>
						</tr>
						{group.rows.map(([key, label]) => (
							<tr key={key}>
								<th
									scope="row"
									className="px-3 py-1.5 text-left font-normal sm:px-5"
								>
									{label}
								</th>
								{TIERS.map(tier => (
									<td
										key={tier.id}
										className={cn(
											"px-3 py-1.5 text-right tabular-nums sm:px-5",
											tier.id === workspace.tier && "bg-primary/10"
										)}
									>
										{formatLimit(
											tierLimit(key, tier.id),
											TIER_LIMITS[key].unit
										)}
									</td>
								))}
							</tr>
						))}
					</tbody>
				))}
				<tfoot>
					<tr>
						<td colSpan={TIERS.length + 1} className="h-3" />
					</tr>
				</tfoot>
			</table>
		</div>
	);
}
