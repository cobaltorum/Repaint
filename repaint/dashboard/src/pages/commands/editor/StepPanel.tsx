import type { CustomCommandStepType } from "@repaint/config";
import type { ResponseVariableDefinitions } from "@repaint/responses";
import { useEffect, useMemo, useState } from "react";

import { Button } from "@/components/ui/Button";
import { undoKeys, useHistory } from "@/lib/History";
import {
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle
} from "@/components/ui/Dialog";
import {
	CODE_INPUT,
	Issue,
	SettingsCard,
	StackedSetting,
	StepIcons,
	StepTypes,
	stepLabel,
	type DraftObject
} from "./Fields";
import {
	StepOutputs,
	StepSettings,
	checkExpression,
	checkStep,
	checkText,
	fieldsOf,
	normalizeStep,
	type FieldContext
} from "./StepSettings";

/**
 * The punishments that take a duration; switching to another clears it, since the form hides it.
 */
const PUNISHMENTS_WITH_DURATION: readonly string[] = ["Warn", "Mute", "Ban"];

/**
 * A step being edited and where it goes.
 */
export interface StepEdit {
	readonly step: DraftObject;
	readonly isNew: boolean;
	/** Puts the edited step in place. */
	readonly apply: (step: DraftObject) => void;
	/** The variables available where the step runs. */
	readonly variables: ResponseVariableDefinitions;
}

/**
 * Edits one step in a panel that slides in from the right, on its own copy until Apply, so the
 * flow stays in view.
 */
export function StepPanel({
	edit,
	open,
	usedIds,
	onOpenChange
}: {
	/** The step, kept while the panel closes. */
	readonly edit: StepEdit | null;
	readonly open: boolean;
	/** Every step name in the command. */
	readonly usedIds: ReadonlySet<string>;
	readonly onOpenChange: (open: boolean) => void;
}) {
	const history = useHistory<DraftObject>({});
	const draft = history.value;
	const [error, setError] = useState("");
	const type = String(draft.type ?? "") as CustomCommandStepType;
	const variables = edit?.variables ?? {};
	const Icon = StepIcons[type];
	const description = StepTypes.flatMap(group => group.types).find(
		entry => entry.type === type
	)?.description;

	useEffect(() => {
		if (!open || !edit) return;

		history.reset(structuredClone(edit.step));
		setError("");
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [open, edit]);

	const set = (field: string, value: unknown) => {
		setError("");
		history.set(current => ({ ...current, [field]: value }));
	};

	const idError = useMemo(() => {
		const id = typeof draft.id === "string" ? draft.id : "";

		if (!id) return undefined;
		if (!/^[a-z][a-z0-9_]{0,31}$/.test(id))
			return "Start with a letter, then use lowercase letters, numbers, and underscores.";
		if (id !== edit?.step.id && usedIds.has(id))
			return "Another step already uses this name.";

		return undefined;
	}, [draft.id, edit, usedIds]);

	const fields: FieldContext = {
		draft,
		variables,
		set,
		switchPunishment: action => {
			setError("");
			history.set(current =>
				PUNISHMENTS_WITH_DURATION.includes(action)
					? { ...current, action }
					: { ...current, action, duration: "" }
			);
		},
		expressionError: (field, expectsId = false) =>
			checkExpression(String(draft[field] ?? ""), variables, expectsId),
		textError: field => checkText(String(draft[field] ?? ""), variables)
	};

	const apply = () => {
		const fieldErrors = fieldsOf(type, draft)
			.map(([field, kind]) =>
				kind === "text"
					? fields.textError(field)
					: fields.expressionError(field, kind === "id")
			)
			.filter(Boolean);
		const problem = idError ?? fieldErrors[0] ?? checkStep(draft);

		if (problem) return setError(problem);

		edit?.apply(normalizeStep(draft));
		onOpenChange(false);
	};

	const outputs = StepOutputs[type];
	const stepName = typeof draft.id === "string" ? draft.id : "";

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent
				className="max-h-[calc(100dvh-4rem)] grid-rows-[auto_minmax(0,1fr)_auto] gap-0 overflow-hidden rounded-[10px] border-0 bg-background p-0 shadow-[0_24px_64px_rgb(0_0_0/0.5)] sm:max-w-2xl"
				// Keep focus off the first field, so a long form doesn't open scrolled to it.
				onOpenAutoFocus={event => event.preventDefault()}
				onKeyDown={undoKeys(history)}
			>
				<DialogHeader className="gap-1 px-6 pt-6 pb-4">
					<DialogTitle className="flex items-center gap-2.5 text-2xl font-bold tracking-tight">
						{Icon ? (
							<span className="grid size-9 place-items-center rounded-[7px] bg-primary/15 text-lilac">
								<Icon aria-hidden="true" className="size-5" />
							</span>
						) : null}
						{edit?.isNew
							? `Add ${stepLabel(type).toLowerCase()}`
							: stepLabel(type)}
					</DialogTitle>
					{description ? (
						<DialogDescription className="text-[15.5px]">
							{description}
						</DialogDescription>
					) : null}
				</DialogHeader>

				<div className="grid min-h-0 flex-1 content-start gap-3 overflow-y-auto px-6 pb-6">
					{type ? <StepSettings type={type} fields={fields} /> : null}

					{outputs ? (
						<SettingsCard>
							<StackedSetting
								label="Results"
								description="Name this step to use what it produced in later steps."
								issue={idError}
							>
								<input
									type="text"
									aria-label="Step name"
									className={CODE_INPUT}
									value={stepName}
									placeholder="Not named"
									autoComplete="off"
									spellCheck={false}
									aria-invalid={idError ? true : undefined}
									onChange={event =>
										set("id", event.target.value || null)
									}
								/>
								{stepName && !idError ? (
									<div className="flex flex-wrap gap-1.5">
										{outputs.map(output => (
											<code
												key={output}
												className="rounded-[4px] bg-primary/15 px-1.5 py-0.5 font-mono text-[13.5px] text-lilac"
											>
												steps.{stepName}.{output}
											</code>
										))}
									</div>
								) : null}
							</StackedSetting>
						</SettingsCard>
					) : null}
				</div>

				<div className="grid gap-3 border-t border-white/[0.06] px-6 py-4">
					{error ? <Issue>{error}</Issue> : null}
					<div className="flex justify-end gap-2">
						<DialogClose asChild>
							<Button variant="secondary" className="rounded-[6px]">
								Cancel
							</Button>
						</DialogClose>
						<Button
							className="rounded-[6px] shadow-none active:translate-y-0 active:shadow-none"
							onClick={apply}
						>
							{edit?.isNew ? "Add step" : "Apply"}
						</Button>
					</div>
				</div>
			</DialogContent>
		</Dialog>
	);
}
