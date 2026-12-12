import { useServerFn } from "@tanstack/react-start";
import type { DashboardPluginApp, DashboardPluginKind } from "@repaint/dashboard-contracts";
import { tierLimit, type TierId } from "@repaint/config/tiers";
import { Copy, KeyRound, Plug, Plus, Webhook } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { Reveal } from "@/components/message-editor/Parts";
import { CountInput, DelayInput } from "@/components/settings/Inputs";
import { SettingSection, SubpageHeader } from "@/components/settings/Layout";
import { Button } from "@/components/ui/Button";
import { Checkbox } from "@/components/ui/Checkbox";
import {
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle
} from "@/components/ui/Dialog";
import { Skeleton } from "@/components/ui/Skeleton";
import { Switch } from "@/components/ui/Switch";
import { useDraft } from "@/lib/Draft";
import { timeAgo } from "@/lib/Errors";
import { undoKeys, useHistory } from "@/lib/History";
import { durationToMs, msToDuration } from "@/lib/Moderation";
import { useRowKeys } from "@/lib/Rows";
import { Select } from "@/pages/commands/editor/Fields";
import { Labeled, TextInput } from "@/pages/moderation/Shared";
import {
	createPluginKey,
	loadPlugins,
	removePluginWebhook,
	revokePluginKey,
	rotatePluginKey,
	setPluginWebhook
} from "@/server/Settings";
import { EditorDialog, ItemRow, Row } from "./Shared";

type Loaded = Awaited<ReturnType<typeof loadPlugins>>;

type DraftApp = ReturnType<typeof useDraft>["draft"]["detection"]["plugins"]["apps"][number];

type DraftKind = DraftApp["kinds"][number];

/** How long a rotated key keeps working beside its replacement. */
const ROTATE_OVERLAP_HOURS = 24;

const ago = (at: number) => timeAgo(new Date(at).toISOString());

/**
 * Auto Moderation › Plugins: apps that send signals about members to AI Auto Moderation.
 */
export function Plugins() {
	const { workspace, draft, update } = useDraft();
	const load = useServerFn(loadPlugins);
	const [plugins, setPlugins] = useState<Loaded | null>(null);
	const [error, setError] = useState("");
	const [reads, setReads] = useState(0);
	const [editing, setEditing] = useState<number | null>(null);
	const [isConnecting, setConnecting] = useState(false);
	const [leaving, setLeaving] = useState<number | null>(null);
	const apps = draft.detection.plugins.apps;
	const rows = useRowKeys(apps.length);
	const limit = plugins?.appLimit ?? tierLimit("plugin_apps", workspace.tier as TierId);
	const guildId = workspace.server.id;

	useEffect(() => {
		let isCurrent = true;

		setError("");
		load({ data: { guildId } })
			.then(result => isCurrent && setPlugins(result))
			.catch(
				() =>
					isCurrent &&
					setError("The plugins couldn't be loaded. Try again in a moment.")
			);

		return () => {
			isCurrent = false;
		};
	}, [guildId, reads, load]);

	const write = (next: DraftApp[]) =>
		update(config => void (config.detection.plugins.apps = next));
	const reload = () => setReads(value => value + 1);
	const nameOf = (app: DraftApp) =>
		app.name ?? plugins?.registered.find(entry => entry.id === app.id)?.name ?? app.id;

	return (
		<>
			<SubpageHeader title="Plugins">
				<p className="text-[17px] text-muted-foreground">
					Plugins are apps that tell AI Auto Moderation about members, such as a
					report from another bot. Connect an app, turn on the signals you want
					counted, then give it a key.
				</p>
			</SubpageHeader>

			<SettingSection
				label="Apps"
				note={`Your plan connects up to ${limit} ${limit === 1 ? "app" : "apps"}.${plugins?.apiOrigin ? ` Apps call the Plugin API at ${plugins.apiOrigin}/v1.` : ""}`}
			>
				{error ? (
					<div
						role="alert"
						className="flex items-center gap-4 rounded-[10px] bg-card px-5 py-4 duration-200 animate-in fade-in"
					>
						<p className="flex-1 text-[15.5px] text-destructive">{error}</p>
						<Button
							variant="secondary"
							className="rounded-[6px]"
							onClick={reload}
						>
							Try again
						</Button>
					</div>
				) : !plugins ? (
					<Skeleton className="h-[76px] rounded-[10px] bg-card" />
				) : (
					<>
						<Reveal isOpen={!apps.length} gap={8}>
							<p className="rounded-[10px] bg-card px-5 py-4 text-[15.5px] text-muted-foreground">
								No apps connected yet.
							</p>
						</Reveal>
						{apps.map((app, index) => {
							const key = rows.keys[index]!;
							const loaded = plugins.apps.find(entry => entry.id === app.id);
							const isPaused = index >= limit;

							return (
								<ItemRow
									key={key}
									icon={Plug}
									title={nameOf(app)}
									summary={
										isPaused
											? "Paused: over your plan's limit"
											: describeApp(app, loaded)
									}
									isDimmed={isPaused}
									isNew={rows.isNew(key)}
									isLeaving={leaving === key}
									onEdit={() => setEditing(index)}
									onRemove={() => setLeaving(key)}
									onGone={() => {
										setLeaving(null);
										rows.remove(index);
										write(
											apps.filter(
												(_, position) => position !== index
											)
										);
									}}
								/>
							);
						})}
						<Button
							variant="secondary"
							className="w-fit gap-2 rounded-[6px]"
							disabled={apps.length >= limit}
							onClick={() => setConnecting(true)}
						>
							<Plus aria-hidden="true" className="size-4" />
							Connect an app
						</Button>
					</>
				)}
			</SettingSection>

			<SettingSection label="Quiet apps">
				<div className="grid gap-5 rounded-[10px] bg-card px-5 py-4">
					<Row
						title="Call an app quiet after"
						description="An app that hasn't been heard from for this long is shown as quiet, so you notice when one stops working."
					>
						<DelayInput
							label="Call an app quiet after"
							minimum={300_000}
							maximum={86_400_000}
							value={draft.detection.plugins.quiet_after_minutes * 60_000}
							onChange={delay =>
								delay !== null &&
								update(
									config =>
										void (config.detection.plugins.quiet_after_minutes =
											Math.round(delay / 60_000))
								)
							}
						/>
					</Row>
				</div>
			</SettingSection>

			{plugins ? (
				<>
					<ConnectDialog
						open={isConnecting}
						onOpenChange={setConnecting}
						registered={plugins.registered.filter(
							entry => !apps.some(app => app.id === entry.id)
						)}
						taken={new Set(apps.map(app => app.id))}
						onConnect={app => {
							rows.add();
							write([...apps, app]);
						}}
					/>
					<AppDialog
						open={editing !== null}
						onOpenChange={open => !open && setEditing(null)}
						app={editing === null ? null : (apps[editing] ?? null)}
						name={editing === null || !apps[editing] ? "" : nameOf(apps[editing])}
						loaded={
							editing === null
								? undefined
								: plugins.apps.find(entry => entry.id === apps[editing]?.id)
						}
						canSetWebhooks={plugins.canSetWebhooks}
						onSave={app =>
							write(
								apps.map((other, position) =>
									position === editing ? app : other
								)
							)
						}
						onChanged={reload}
					/>
				</>
			) : null}
		</>
	);
}

/**
 * How an app is doing, in a line.
 */
function describeApp(app: DraftApp, loaded: DashboardPluginApp | undefined): string {
	const signals = `${app.kinds.length} ${app.kinds.length === 1 ? "signal" : "signals"} on`;

	if (!loaded) return `${signals}. Save to finish connecting it`;
	if (loaded.heardAt === null) return `${signals}. Not heard from yet`;

	return `${signals}. Heard from ${ago(loaded.heardAt)}, ${loaded.accepted} accepted and ${loaded.refused} refused today`;
}

/**
 * Connects a listed app, or the server's own.
 */
function ConnectDialog({
	open,
	onOpenChange,
	registered,
	taken,
	onConnect
}: {
	readonly open: boolean;
	readonly onOpenChange: (open: boolean) => void;
	/** Listed apps not yet connected. */
	readonly registered: readonly { readonly id: string; readonly name: string }[];
	readonly taken: ReadonlySet<string>;
	readonly onConnect: (app: DraftApp) => void;
}) {
	const [choice, setChoice] = useState("");
	const [ownId, setOwnId] = useState("");
	const [ownName, setOwnName] = useState("");
	const [error, setError] = useState("");
	const [wasOpen, setWasOpen] = useState(false);

	if (open !== wasOpen) {
		setWasOpen(open);
		if (open) {
			setChoice(registered[0]?.id ?? "own");
			setOwnId("");
			setOwnName("");
			setError("");
		}
	}

	const save = () => {
		if (choice !== "own") {
			onConnect({ id: choice, name: null, kinds: [] });
			return onOpenChange(false);
		}

		const id = `own.${ownId}`;

		if (!/^[a-z][a-z0-9_]{1,31}$/.test(ownId))
			return setError(
				"Give the app an ID of 2 to 32 lowercase letters, digits or _, starting with a letter."
			);
		if (taken.has(id)) return setError("That app is already connected.");
		if (!ownName.trim()) return setError("Name the app.");

		onConnect({ id, name: ownName.trim(), kinds: [] });
		onOpenChange(false);
	};

	return (
		<EditorDialog
			open={open}
			onOpenChange={onOpenChange}
			icon={Plug}
			title="Connect an app"
			description="It can send signals once it has a key and you've turned its signals on."
			error={error}
			saveLabel="Connect"
			onSave={save}
		>
			<div className="grid gap-5 rounded-[8px] bg-card p-4">
				<Row title="App">
					<Select
						label="App"
						value={choice}
						options={[
							...registered.map(entry => ({
								value: entry.id,
								label: entry.name
							})),
							{ value: "own", label: "Your own app" }
						]}
						className="w-56"
						onChange={value => {
							setChoice(value);
							setError("");
						}}
					/>
				</Row>
				<Reveal isOpen={choice === "own"}>
					<div className="grid gap-5 pt-1">
						<Labeled
							title="ID"
							description={
								<>
									Your app sends its full ID,{" "}
									<code className="font-mono text-[14.5px] text-foreground">
										own.{ownId || "your_id"}
									</code>
									, when it talks to Repaint.
								</>
							}
						>
							<div className="flex items-center gap-2">
								<span className="font-mono text-[15.5px] text-muted-foreground">
									own.
								</span>
								<TextInput
									label="App ID"
									value={ownId}
									maxLength={32}
									onChange={value => {
										setOwnId((value ?? "").toLowerCase());
										setError("");
									}}
								/>
							</div>
						</Labeled>
						<Labeled title="Name">
							<TextInput
								label="App name"
								value={ownName}
								maxLength={40}
								onChange={value => {
									setOwnName(value ?? "");
									setError("");
								}}
							/>
						</Labeled>
					</div>
				</Reveal>
			</div>
		</EditorDialog>
	);
}

/**
 * One app: the signals it may send, its keys, and its webhook. Signals are saved with the page;
 * keys and the webhook change at once.
 */
function AppDialog({
	open,
	onOpenChange,
	app,
	name,
	loaded,
	canSetWebhooks,
	onSave,
	onChanged
}: {
	readonly open: boolean;
	readonly onOpenChange: (open: boolean) => void;
	readonly app: DraftApp | null;
	readonly name: string;
	/** What the bot knows of it, or nothing until it's saved. */
	readonly loaded: DashboardPluginApp | undefined;
	readonly canSetWebhooks: boolean;
	readonly onSave: (app: DraftApp) => void;
	/** Reads the plugins again after a key or webhook change. */
	readonly onChanged: () => void;
}) {
	const history = useHistory<DraftApp | null>(app);
	const [wasOpen, setWasOpen] = useState(false);
	const [error, setError] = useState("");

	if (open !== wasOpen) {
		setWasOpen(open);
		if (open) {
			history.reset(app && structuredClone(app));
			setError("");
		}
	}

	const shown = history.value ?? app;

	if (!shown) return null;

	const declared = loaded?.kinds ?? [];
	// A kind turned on that the app no longer declares stays listed, so it can be turned off.
	const kinds: DashboardPluginKind[] = [
		...declared,
		...shown.kinds
			.filter(kind => !declared.some(entry => entry.kind === kind.kind))
			.map(kind => ({
				kind: kind.kind,
				version: 0,
				label: kind.label,
				description: "The app no longer sends this signal.",
				display: "",
				fields: [],
				weight: kind.weight,
				expiresAfter: kind.expires_after
			}))
	];
	const setKind = (kind: string, next: DraftKind | null) => {
		history.set({
			...shown,
			kinds: next
				? shown.kinds.some(entry => entry.kind === kind)
					? shown.kinds.map(entry => (entry.kind === kind ? next : entry))
					: [...shown.kinds, next]
				: shown.kinds.filter(entry => entry.kind !== kind)
		});
		setError("");
	};

	return (
		<EditorDialog
			open={open}
			onOpenChange={onOpenChange}
			icon={Plug}
			title={name}
			description={shown.id}
			error={error}
			saveLabel="Apply"
			size="lg"
			onSave={() => {
				onSave(shown);
				onOpenChange(false);
			}}
			onKeyDown={undoKeys(history)}
		>
			<Part title="Signals">
				{kinds.length ? (
					kinds.map(kind => {
						const on =
							shown.kinds.find(entry => entry.kind === kind.kind) ?? null;

						return (
							<div
								key={kind.kind}
								className="rounded-[8px] bg-card px-4 py-3.5"
							>
								<Row
									title={kind.label}
									description={kind.description || kind.kind}
								>
									<Switch
										checked={on !== null}
										aria-label={`Count ${kind.label}`}
										onCheckedChange={checked =>
											setKind(
												kind.kind,
												checked
													? {
															kind: kind.kind,
															label: kind.label,
															weight: kind.weight,
															min_confidence: 0,
															expires_after:
																kind.expiresAfter
														}
													: null
											)
										}
									/>
								</Row>
								<Reveal isOpen={on !== null}>
									{on ? (
										<div className="mt-4 grid gap-5 border-t border-white/[0.06] pt-4">
											<Row
												title="Weight"
												description="How much it adds to a member's risk."
											>
												<CountInput
													label={`${kind.label} weight`}
													value={on.weight}
													minimum={0}
													maximum={1_000}
													onChange={weight =>
														setKind(kind.kind, {
															...on,
															weight
														})
													}
												/>
											</Row>
											<Row
												title="Counts for"
												description="From a minute to 90 days."
											>
												<DelayInput
													label={`${kind.label} counts for`}
													minimum={60_000}
													maximum={7_776_000_000}
													value={
														durationToMs(
															on.expires_after
														) ?? 1_209_600_000
													}
													onChange={delay =>
														delay !== null &&
														setKind(kind.kind, {
															...on,
															expires_after:
																msToDuration(delay)
														})
													}
												/>
											</Row>
										</div>
									) : null}
								</Reveal>
							</div>
						);
					})
				) : (
					<p className="rounded-[8px] bg-card px-4 py-3.5 text-[15.5px] text-muted-foreground">
						{loaded
							? "The app hasn't said what it sends yet. It does so with one of its keys."
							: "Save to finish connecting it. Then make it a key, and it can say what it sends."}
					</p>
				)}
			</Part>

			{loaded ? (
				<>
					<Keys app={loaded} onChanged={onChanged} onError={setError} />
					<WebhookPart
						app={loaded}
						canSet={canSetWebhooks}
						onChanged={onChanged}
						onError={setError}
					/>
				</>
			) : null}
		</EditorDialog>
	);
}

/**
 * A titled part of the app's dialog.
 */
function Part({
	title,
	note,
	children
}: {
	readonly title: string;
	readonly note?: string;
	readonly children: ReactNode;
}) {
	return (
		<section className="mt-3 grid gap-2.5 first:mt-0">
			<div className="ml-1 grid gap-0.5">
				<h3 className="text-[15px] font-bold tracking-[0.05em] text-muted-foreground uppercase">
					{title}
				</h3>
				{note ? <p className="text-[14px] text-subtle">{note}</p> : null}
			</div>
			{children}
		</section>
	);
}

/**
 * An app's keys: made, rotated and revoked at once.
 */
function Keys({
	app,
	onChanged,
	onError
}: {
	readonly app: DashboardPluginApp;
	readonly onChanged: () => void;
	readonly onError: (message: string) => void;
}) {
	const { workspace } = useDraft();
	const rotate = useServerFn(rotatePluginKey);
	const revoke = useServerFn(revokePluginKey);
	const [isMaking, setMaking] = useState(false);
	const [secret, setSecret] = useState<string | null>(null);
	const [revoking, setRevoking] = useState<string | null>(null);
	const [isWorking, setWorking] = useState(false);
	const request = { guildId: workspace.server.id, csrfToken: workspace.csrfToken };
	const run = async (work: () => Promise<void>) => {
		setWorking(true);
		onError("");
		try {
			await work();
			onChanged();
		} catch {
			onError("That couldn't be done. Try again in a moment.");
		} finally {
			setWorking(false);
		}
	};
	const live = app.keys.filter(
		key => key.revokedAt === null && (key.expiresAt === null || key.expiresAt > Date.now())
	);

	return (
		<Part title="Keys" note="Keys change at once, without saving.">
			{live.map(key => (
				<div
					key={key.id}
					className="flex min-h-[68px] items-center gap-3 rounded-[8px] bg-card px-4 py-3"
				>
					<KeyRound
						aria-hidden="true"
						className="size-5 shrink-0 text-muted-foreground"
					/>
					<div className="min-w-0 flex-1">
						<p className="truncate text-[16px] font-semibold">{key.name}</p>
						<p className="text-[14.5px] text-muted-foreground">
							{key.expiresAt !== null
								? `Stops working ${ago(key.expiresAt)}`
								: key.lastUsedAt !== null
									? `Last used ${ago(key.lastUsedAt)}`
									: "Not used yet"}
							, made {ago(key.createdAt)}
						</p>
					</div>
					{key.expiresAt === null ? (
						<Button
							variant="secondary"
							className="rounded-[6px]"
							disabled={isWorking}
							onClick={() =>
								run(async () => {
									const reply = await rotate({
										data: {
											...request,
											keyId: key.id,
											overlapHours: ROTATE_OVERLAP_HOURS
										}
									});

									if (reply.status === "issued") setSecret(reply.key);
									else onError(reply.message);
								})
							}
						>
							Replace
						</Button>
					) : null}
					<Button
						variant="secondary"
						className="rounded-[6px]"
						disabled={isWorking}
						onClick={() => setRevoking(key.id)}
					>
						Revoke
					</Button>
				</div>
			))}
			<Button
				variant="secondary"
				className="w-fit gap-2 rounded-[6px]"
				disabled={isWorking}
				onClick={() => setMaking(true)}
			>
				<Plus aria-hidden="true" className="size-4" />
				Make a key
			</Button>

			<KeyDialog
				open={isMaking}
				onOpenChange={setMaking}
				app={app}
				onIssued={key => {
					setSecret(key);
					onChanged();
				}}
			/>
			<SecretDialog
				secret={secret}
				title="Copy the key now"
				description={`It isn't shown again. A replaced key keeps working for ${ROTATE_OVERLAP_HOURS} hours, so you have time to switch.`}
				onClose={() => setSecret(null)}
			/>
			<Dialog open={revoking !== null} onOpenChange={open => !open && setRevoking(null)}>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>Revoke this key?</DialogTitle>
						<DialogDescription>
							It stops working at once, and can't be turned back on.
						</DialogDescription>
					</DialogHeader>
					<DialogFooter>
						<DialogClose asChild>
							<Button variant="secondary">Keep it</Button>
						</DialogClose>
						<Button
							variant="destructive"
							onClick={() => {
								const keyId = revoking!;

								setRevoking(null);
								void run(async () => {
									await revoke({ data: { ...request, keyId } });
								});
							}}
						>
							Revoke
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</Part>
	);
}

/**
 * Makes a key for an app.
 */
function KeyDialog({
	open,
	onOpenChange,
	app,
	onIssued
}: {
	readonly open: boolean;
	readonly onOpenChange: (open: boolean) => void;
	readonly app: DashboardPluginApp;
	readonly onIssued: (key: string) => void;
}) {
	const { workspace } = useDraft();
	const create = useServerFn(createPluginKey);
	const [name, setName] = useState("");
	const [kinds, setKinds] = useState<string[]>([]);
	const [perMinute, setPerMinute] = useState<number | null>(null);
	const [error, setError] = useState("");
	const [isWorking, setWorking] = useState(false);
	const [wasOpen, setWasOpen] = useState(false);

	if (open !== wasOpen) {
		setWasOpen(open);
		if (open) {
			setName("");
			setKinds([]);
			setPerMinute(null);
			setError("");
		}
	}

	const save = async () => {
		if (isWorking) return;
		if (!name.trim()) return setError("Name the key.");

		setWorking(true);
		try {
			const reply = await create({
				data: {
					guildId: workspace.server.id,
					csrfToken: workspace.csrfToken,
					appId: app.id,
					name: name.trim(),
					kinds,
					requestsPerMinute: perMinute
				}
			});

			if (reply.status === "refused") return setError(reply.message);

			onOpenChange(false);
			onIssued(reply.key);
		} catch {
			setError("The key couldn't be made. Try again in a moment.");
		} finally {
			setWorking(false);
		}
	};

	return (
		<EditorDialog
			open={open}
			onOpenChange={onOpenChange}
			icon={KeyRound}
			title="Make a key"
			description="The app sends this key with each signal."
			error={error}
			saveLabel={isWorking ? "Making…" : "Make key"}
			onSave={() => void save()}
		>
			<div className="grid gap-5 rounded-[8px] bg-card p-4">
				<Labeled title="Name" description="Such as where it's used.">
					<TextInput
						label="Key name"
						value={name}
						maxLength={40}
						onChange={value => {
							setName(value ?? "");
							setError("");
						}}
					/>
				</Labeled>
				{app.kinds.length ? (
					<Labeled
						title="Only these signals"
						description="Leave all unticked for every signal."
					>
						<div className="grid grid-cols-2 gap-2 max-sm:grid-cols-1">
							{app.kinds.map(kind => (
								<label
									key={kind.kind}
									className="flex min-h-10 cursor-pointer items-center gap-2.5 rounded-[5px] bg-secondary px-3 py-2 text-[15.5px]"
								>
									<Checkbox
										checked={kinds.includes(kind.kind)}
										onCheckedChange={checked =>
											setKinds(
												checked
													? [...kinds, kind.kind]
													: kinds.filter(
															entry =>
																entry !== kind.kind
														)
											)
										}
									/>
									{kind.label}
								</label>
							))}
						</div>
					</Labeled>
				) : null}
				<Row
					title="Own request limit"
					description="Otherwise it shares the server's limit."
				>
					<Switch
						checked={perMinute !== null}
						aria-label="Own request limit"
						onCheckedChange={checked => setPerMinute(checked ? 60 : null)}
					/>
				</Row>
				<Reveal isOpen={perMinute !== null}>
					<Row title="Requests a minute">
						<CountInput
							label="Requests a minute"
							value={perMinute ?? 60}
							minimum={1}
							maximum={100_000}
							onChange={setPerMinute}
						/>
					</Row>
				</Reveal>
			</div>
		</EditorDialog>
	);
}

/**
 * Where an app hears what becomes of its cases.
 */
function WebhookPart({
	app,
	canSet,
	onChanged,
	onError
}: {
	readonly app: DashboardPluginApp;
	/** Whether this instance can keep webhook secrets. */
	readonly canSet: boolean;
	readonly onChanged: () => void;
	readonly onError: (message: string) => void;
}) {
	const { workspace } = useDraft();
	const set = useServerFn(setPluginWebhook);
	const remove = useServerFn(removePluginWebhook);
	const [isSetting, setSetting] = useState(false);
	const [url, setUrl] = useState("");
	const [error, setError] = useState("");
	const [secret, setSecret] = useState<string | null>(null);
	const [isWorking, setWorking] = useState(false);
	const request = {
		guildId: workspace.server.id,
		csrfToken: workspace.csrfToken,
		appId: app.id
	};
	const { webhook } = app;

	if (!canSet)
		return (
			<Part title="Webhook">
				<p className="rounded-[8px] bg-card px-4 py-3.5 text-[15.5px] text-muted-foreground">
					Webhooks aren't set up on this Repaint instance. The app can still read its
					cases through the API.
				</p>
			</Part>
		);

	const save = async () => {
		if (isWorking) return;
		if (!/^https:\/\/\S+$/.test(url.trim())) return setError("Use an https:// address.");

		setWorking(true);
		try {
			const reply = await set({ data: { ...request, url: url.trim() } });

			if (reply.status === "refused") return setError(reply.message);

			setSetting(false);
			setSecret(reply.secret);
			onChanged();
		} catch {
			setError("The webhook couldn't be set. Try again in a moment.");
		} finally {
			setWorking(false);
		}
	};

	return (
		<Part title="Webhook" note="The webhook changes at once, without saving.">
			<div className="flex min-h-[68px] items-center gap-3 rounded-[8px] bg-card px-4 py-3">
				<Webhook aria-hidden="true" className="size-5 shrink-0 text-muted-foreground" />
				<div className="min-w-0 flex-1">
					<p className="truncate text-[16px] font-semibold">
						{webhook?.url ?? "No webhook"}
					</p>
					<p
						className={
							webhook?.failedAt != null
								? "text-[14.5px] text-destructive"
								: "text-[14.5px] text-muted-foreground"
						}
					>
						{!webhook
							? "Tells the app what becomes of its cases, signed with a secret."
							: webhook.failedAt !== null
								? `Failing since ${ago(webhook.failedAt)}: ${webhook.failure ?? "it failed"}`
								: webhook.deliveredAt !== null
									? `Last delivered ${ago(webhook.deliveredAt)}`
									: "Nothing sent yet"}
					</p>
				</div>
				<Button
					variant="secondary"
					className="rounded-[6px]"
					disabled={isWorking}
					onClick={() => {
						setUrl(webhook?.url ?? "");
						setError("");
						setSetting(true);
					}}
				>
					{webhook ? "Change" : "Set"}
				</Button>
				{webhook ? (
					<Button
						variant="secondary"
						className="rounded-[6px]"
						disabled={isWorking}
						onClick={async () => {
							setWorking(true);
							onError("");
							try {
								await remove({ data: request });
								onChanged();
							} catch {
								onError(
									"The webhook couldn't be removed. Try again in a moment."
								);
							} finally {
								setWorking(false);
							}
						}}
					>
						Remove
					</Button>
				) : null}
			</div>

			<EditorDialog
				open={isSetting}
				onOpenChange={setSetting}
				icon={Webhook}
				title={webhook ? "Change the webhook" : "Set a webhook"}
				description="Setting it makes a new signing secret, shown once."
				error={error}
				saveLabel={isWorking ? "Setting…" : "Set webhook"}
				onSave={() => void save()}
			>
				<div className="grid gap-5 rounded-[8px] bg-card p-4">
					<Labeled title="Address">
						<TextInput
							label="Webhook address"
							value={url}
							placeholder="https://"
							maxLength={500}
							onChange={value => {
								setUrl(value ?? "");
								setError("");
							}}
						/>
					</Labeled>
				</div>
			</EditorDialog>
			<SecretDialog
				secret={secret}
				title="Copy the signing secret now"
				description="It isn't shown again. The app checks each delivery with it."
				onClose={() => setSecret(null)}
			/>
		</Part>
	);
}

/**
 * Shows a secret once, with a copy button.
 */
function SecretDialog({
	secret,
	title,
	description,
	onClose
}: {
	readonly secret: string | null;
	readonly title: string;
	readonly description: string;
	readonly onClose: () => void;
}) {
	const [isCopied, setCopied] = useState(false);
	const [shown, setShown] = useState(secret);

	// Keeps the secret on screen while the dialog animates closed.
	if (secret !== null && secret !== shown) {
		setShown(secret);
		setCopied(false);
	}

	return (
		<Dialog open={secret !== null} onOpenChange={open => !open && onClose()}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>{title}</DialogTitle>
					<DialogDescription>{description}</DialogDescription>
				</DialogHeader>
				<div className="flex items-center gap-2">
					<input
						readOnly
						aria-label="Secret"
						value={shown ?? ""}
						className="h-10 min-w-0 flex-1 rounded-[5px] bg-secondary px-3 font-mono text-[14.5px] outline-none focus-visible:ring-2 focus-visible:ring-ring"
						onFocus={event => event.target.select()}
					/>
					<Button
						variant="secondary"
						className="gap-2 rounded-[6px]"
						onClick={() => {
							void navigator.clipboard.writeText(shown ?? "");
							setCopied(true);
						}}
					>
						<Copy aria-hidden="true" className="size-4" />
						{isCopied ? "Copied" : "Copy"}
					</Button>
				</div>
				<DialogFooter>
					<DialogClose asChild>
						<Button>Done</Button>
					</DialogClose>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
