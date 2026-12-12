import { useServerFn } from "@tanstack/react-start";
import type { NativeAutomodRule } from "@repaint/config";
import type { NativeAutomodRuleSummary } from "@repaint/dashboard-contracts";
import {
	AtSign,
	ListChecks,
	MessagesSquare,
	RefreshCw,
	ShieldCheck,
	Type,
	UserRound,
	type LucideIcon
} from "lucide-react";
import { useEffect, useState } from "react";
import { DelayInput } from "@/components/settings/Inputs";
import { SettingSection, SubpageHeader } from "@/components/settings/Layout";
import { Button } from "@/components/ui/Button";
import { Skeleton } from "@/components/ui/Skeleton";
import { Switch } from "@/components/ui/Switch";
import { useDraft } from "@/lib/Draft";
import { undoKeys, useHistory } from "@/lib/History";
import { cn } from "@/lib/Utils";
import { loadNativeAutomodRules } from "@/server/Settings";
import { ActionList, MessagesSection, findActionProblem, type Action } from "./Actions";
import { EditorDialog, ItemRow, Row } from "./Shared";

/**
 * Each Discord trigger type's icon and what it checks.
 */
const TRIGGERS: Readonly<Record<number, { readonly icon: LucideIcon; readonly label: string }>> = {
	1: { icon: Type, label: "Custom words" },
	3: { icon: MessagesSquare, label: "Suspected spam" },
	4: { icon: ListChecks, label: "Commonly flagged words" },
	5: { icon: AtSign, label: "Mention spam" },
	6: { icon: UserRound, label: "Member profile words" }
};

/**
 * Auto Moderation › Discord Native: Discord's own AutoMod rules, with actions Repaint runs after
 * one of them triggers.
 */
export function Native() {
	const { workspace, draft, update } = useDraft();
	const load = useServerFn(loadNativeAutomodRules);
	const [rules, setRules] = useState<NativeAutomodRuleSummary[] | null>(null);
	const [error, setError] = useState("");
	const [isLoading, setLoading] = useState(true);
	const [attempt, setAttempt] = useState(0);
	const [editing, setEditing] = useState<NativeAutomodRule | null>(null);
	const [isOpen, setOpen] = useState(false);
	const mappings = draft.automod.native_rules;
	const guildId = workspace.server.id;

	useEffect(() => {
		let isCurrent = true;

		setLoading(true);
		setError("");
		load({ data: { guildId } })
			.then(result => isCurrent && setRules(result))
			.catch(
				() =>
					isCurrent &&
					setError(
						"Discord's rules couldn't be loaded. Check that Repaint has the Manage Server permission, then try again."
					)
			)
			.finally(() => isCurrent && setLoading(false));

		return () => {
			isCurrent = false;
		};
	}, [guildId, attempt, load]);

	// Rules deleted in Discord keep their actions until they're removed here.
	const missing = rules
		? mappings.filter(mapping => !rules.some(rule => rule.id === mapping.rule_id))
		: [];
	const mappingFor = (rule: NativeAutomodRuleSummary): NativeAutomodRule =>
		mappings.find(mapping => mapping.rule_id === rule.id) ?? {
			rule_id: rule.id,
			name: rule.name,
			enabled: true,
			// The first of Discord's actions starts the follow-up, so it runs once per trigger.
			execution_action: (rule.actions[0] ?? 1) as NativeAutomodRule["execution_action"],
			cooldown_ms: 1_000,
			actions: []
		};
	const save = (mapping: NativeAutomodRule) =>
		update(config => {
			const others = config.automod.native_rules.filter(
				other => other.rule_id !== mapping.rule_id
			);

			// A rule with no actions isn't kept, so it isn't counted or checked.
			config.automod.native_rules = mapping.actions.length ? [...others, mapping] : others;
		});
	const open = (mapping: NativeAutomodRule) => {
		setEditing(mapping);
		setOpen(true);
	};

	return (
		<>
			<SubpageHeader title="Discord Native Auto Moderation">
				<p className="text-[17px] text-muted-foreground">
					Discord runs these rules itself. Add actions for Repaint to run after one
					triggers, such as punishing the member. Their filters and exemptions are
					set in Discord's AutoMod settings.
				</p>
			</SubpageHeader>

			<SettingSection label="Discord's rules">
				{error ? (
					<div
						role="alert"
						className="flex items-center gap-4 rounded-[10px] bg-card px-5 py-4 duration-200 animate-in fade-in"
					>
						<p className="flex-1 text-[15.5px] text-destructive">{error}</p>
						<Button
							variant="secondary"
							className="rounded-[6px]"
							onClick={() => setAttempt(value => value + 1)}
						>
							Try again
						</Button>
					</div>
				) : !rules ? (
					[0, 1, 2].map(index => (
						<Skeleton key={index} className="h-[76px] rounded-[10px] bg-card" />
					))
				) : !rules.length ? (
					<p className="rounded-[10px] bg-card px-5 py-4 text-[15.5px] text-muted-foreground duration-200 animate-in fade-in">
						This server has no Discord AutoMod rules yet. Make one in Server
						Settings › AutoMod, then reload.
					</p>
				) : (
					rules.map(rule => {
						const mapping = mappingFor(rule);
						const isMapped = mappings.some(other => other.rule_id === rule.id);
						const trigger = TRIGGERS[rule.triggerType] ?? {
							icon: ShieldCheck,
							label: "Rule"
						};

						return (
							<ItemRow
								key={rule.id}
								icon={trigger.icon}
								title={rule.name}
								summary={
									!rule.enabled
										? `${trigger.label}, off in Discord`
										: !isMapped
											? `${trigger.label}. Repaint doesn't act on it yet`
											: !mapping.enabled
												? `${trigger.label}. Repaint's actions are off`
												: `${trigger.label}, then Repaint takes ${mapping.actions.length === 1 ? "1 action" : `${mapping.actions.length} actions`}`
								}
								isDimmed={!rule.enabled || (isMapped && !mapping.enabled)}
								isNew={false}
								isLeaving={false}
								canRemove={false}
								control={
									isMapped ? (
										<Switch
											checked={mapping.enabled}
											aria-label={`Repaint's actions for ${rule.name} on`}
											className="mr-1"
											onCheckedChange={checked =>
												save({ ...mapping, enabled: checked })
											}
										/>
									) : null
								}
								onEdit={() => open(mapping)}
								onRemove={() => undefined}
								onGone={() => undefined}
							/>
						);
					})
				)}
				{missing.map(mapping => (
					<ItemRow
						key={mapping.rule_id}
						icon={ShieldCheck}
						title={mapping.name}
						summary="Gone from Discord. Remove it to drop its actions"
						isDimmed
						isNew={false}
						isLeaving={false}
						canEdit={false}
						onEdit={() => undefined}
						onRemove={() => save({ ...mapping, actions: [] })}
						onGone={() => undefined}
					/>
				))}
				<Button
					variant="secondary"
					className="w-fit gap-2 rounded-[6px]"
					disabled={isLoading}
					onClick={() => setAttempt(value => value + 1)}
				>
					<RefreshCw
						aria-hidden="true"
						className={cn("size-4", isLoading && "animate-spin")}
					/>
					Reload Discord's rules
				</Button>
			</SettingSection>

			<MessagesSection />

			<NativeRuleDialog
				open={isOpen}
				onOpenChange={setOpen}
				mapping={editing}
				onSave={save}
			/>
		</>
	);
}

/**
 * Sets up what Repaint does after one Discord rule triggers.
 */
function NativeRuleDialog({
	open,
	onOpenChange,
	mapping,
	onSave
}: {
	readonly open: boolean;
	readonly onOpenChange: (open: boolean) => void;
	readonly mapping: NativeAutomodRule | null;
	readonly onSave: (mapping: NativeAutomodRule) => void;
}) {
	const history = useHistory<NativeAutomodRule | null>(mapping);
	const [wasOpen, setWasOpen] = useState(false);
	const [error, setError] = useState("");

	if (open !== wasOpen) {
		setWasOpen(open);
		if (open) {
			history.reset(mapping && structuredClone(mapping));
			setError("");
		}
	}

	const shown = history.value ?? mapping;

	if (!shown) return null;

	const set = (edit: (next: NativeAutomodRule) => void) => {
		const next = structuredClone(shown);

		edit(next);
		history.set(next);
		setError("");
	};
	const save = () => {
		for (const action of shown.actions as readonly Action[]) {
			const problem = findActionProblem(action);

			if (problem) return setError(problem);
		}

		onSave(shown);
		onOpenChange(false);
	};

	return (
		<EditorDialog
			open={open}
			onOpenChange={onOpenChange}
			icon={ShieldCheck}
			title={shown.name}
			description="When Discord's rule triggers, Repaint runs these in order. With none, Repaint leaves it to Discord."
			error={error}
			saveLabel="Apply"
			size="lg"
			onSave={save}
			onKeyDown={undoKeys(history)}
		>
			<ActionList
				kind="native"
				actions={shown.actions as readonly Action[]}
				onChange={actions =>
					set(next => void (next.actions = actions as NativeAutomodRule["actions"]))
				}
			/>
			<div className="mt-2 grid gap-5 rounded-[8px] bg-card p-4">
				<Row
					title="Cooldown"
					description="After acting on a member, Repaint waits this long before acting on them again for this rule."
				>
					<DelayInput
						label="Cooldown"
						offLabel="No cooldown"
						maximum={86_400_000}
						value={shown.cooldown_ms || null}
						onChange={delay => set(next => void (next.cooldown_ms = delay ?? 0))}
					/>
				</Row>
			</div>
		</EditorDialog>
	);
}
