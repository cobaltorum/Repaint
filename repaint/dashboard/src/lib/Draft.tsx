import { useServerFn } from "@tanstack/react-start";
import type { RawGuildConfig } from "@repaint/config";
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { saveWorkspace } from "@/server/Settings";
import { readUndoKey, useHistory } from "./History";
import type { Workspace } from "./Types";

/**
 * A server's settings as they're being edited.
 */
interface DraftState {
	readonly workspace: Workspace;
	readonly draft: RawGuildConfig;
	readonly isDirty: boolean;
	readonly isSaving: boolean;
	/** Changes the draft. Nothing reaches the server until it's saved. */
	update(change: (draft: RawGuildConfig) => void): void;
	save(): Promise<void>;
	/** Puts back the saved settings. It can be undone. */
	discard(): void;
	readonly canUndo: boolean;
	readonly canRedo: boolean;
	undo(): void;
	redo(): void;
}

const DraftContext = createContext<DraftState | null>(null);

/**
 * Holds one server's draft, and saves or discards it.
 */
export function DraftProvider({
	workspace,
	children
}: {
	readonly workspace: Workspace;
	readonly children: ReactNode;
}) {
	const save = useServerFn(saveWorkspace);
	const [saved, setSaved] = useState({ config: workspace.config, revision: workspace.revision });
	const history = useHistory(workspace.config);
	const draft = history.value;
	const [isSaving, setSaving] = useState(false);
	const isDirty = useMemo(
		() => JSON.stringify(draft) !== JSON.stringify(saved.config),
		[draft, saved]
	);

	const value: DraftState = {
		workspace: { ...workspace, config: saved.config, revision: saved.revision },
		draft,
		isDirty,
		isSaving,
		update: change =>
			history.set(current => {
				const next = structuredClone(current);

				change(next);

				return next;
			}),
		discard: () => history.set(saved.config),
		canUndo: history.canUndo,
		canRedo: history.canRedo,
		undo: history.undo,
		redo: history.redo,
		save: async () => {
			if (isSaving) return;

			setSaving(true);

			try {
				const result = await save({
					data: {
						guildId: workspace.server.id,
						csrfToken: workspace.csrfToken,
						revision: saved.revision,
						json: JSON.stringify(draft)
					}
				});

				if (result.status === "invalid") {
					toast.error("Some settings need fixing first", {
						description: result.issues.map(issue => issue.message).join(" ")
					});
					return;
				}

				const config = JSON.parse(result.json) as RawGuildConfig;

				setSaved({ config, revision: result.revision });
				// What the server saved, which can differ slightly; not a change to undo.
				history.replace(config);
				toast.success("Saved");
			} catch (error) {
				toast.error("Couldn't save", {
					description: error instanceof Error ? error.message : undefined
				});
			} finally {
				setSaving(false);
			}
		}
	};

	const { undo, redo } = history;

	// Ctrl+Z and Ctrl+Y undo setting changes anywhere on the page. Dialogs keep their own.
	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			const target = event.target instanceof Element ? event.target : null;

			if (target?.closest('[role="dialog"], [role="alertdialog"]')) return;

			const action = readUndoKey(event);

			if (!action) return;

			event.preventDefault();
			if (action === "undo") undo();
			else redo();
		};

		window.addEventListener("keydown", onKeyDown);

		return () => window.removeEventListener("keydown", onKeyDown);
	}, [undo, redo]);

	return <DraftContext.Provider value={value}>{children}</DraftContext.Provider>;
}

/**
 * Reads the open server's draft.
 *
 * @returns The draft and what can be done with it.
 */
export function useDraft(): DraftState {
	const state = useContext(DraftContext);

	if (!state) throw new Error("useDraft is used outside a server's pages.");

	return state;
}
