import { useServerFn } from "@tanstack/react-start";
import { AGE_CONFIRMATION_WORDING } from "@repaint/dashboard-contracts";
import { createContext, useContext, useState } from "react";

import { Button } from "@/components/ui/Button";
import { confirmAge } from "@/server/ModerationDashboard";

import { BusyLabel, Modal, ModalCancel, ModalFooter } from "./Controls";

/**
 * The signed-in viewer's age confirmation, shared by the moderation dashboard's pages.
 */
export interface AgeConfirmationState {
	/** When they confirmed, null when they haven't, or undefined while it's being read. */
	readonly confirmedAt: number | null | undefined;

	/** Records a change to it. */
	readonly setConfirmedAt: (confirmedAt: number | null) => void;
}

/**
 * Carries the viewer's age confirmation through the moderation dashboard.
 */
export const AgeConfirmationContext = createContext<AgeConfirmationState>({
	confirmedAt: undefined,
	setConfirmedAt: () => undefined
});

/**
 * Reads the viewer's age confirmation.
 *
 * @returns The confirmation, and how to change it.
 */
export function useAgeConfirmation(): AgeConfirmationState {
	return useContext(AgeConfirmationContext);
}

/**
 * Asks the viewer to confirm they're 18 or older, in the agreed wording, before flagged content is
 * shown. Cancelling records nothing.
 */
export function AgeConfirmationDialog({
	guildId,
	csrfToken,
	onConfirmed,
	onClose
}: {
	/** The server it's asked from, which the viewer moderates. */
	readonly guildId: string;
	readonly csrfToken: string;
	readonly onConfirmed: (confirmedAt: number) => void;
	/** Closes the dialog. Cancelling records nothing. */
	readonly onClose: () => void;
}) {
	const confirm = useServerFn(confirmAge);
	const [isSaving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const submit = async () => {
		if (isSaving) return;

		setSaving(true);
		setError(null);
		try {
			const result = await confirm({
				data: { guildId, csrfToken, version: AGE_CONFIRMATION_WORDING.version }
			});

			if (result.confirmedAt !== null) onConfirmed(result.confirmedAt);
		} catch (failure) {
			setError(failure instanceof Error ? failure.message : "That couldn't be saved.");
		} finally {
			setSaving(false);
		}
	};

	return (
		<Modal title={AGE_CONFIRMATION_WORDING.title} onClose={onClose}>
			{AGE_CONFIRMATION_WORDING.paragraphs.map(paragraph => (
				<p key={paragraph} className="text-[15.5px] text-muted-foreground">
					{paragraph}
				</p>
			))}
			<ModalFooter>
				{error ? (
					<p role="alert" className="mr-auto text-[15px] text-destructive">
						{error}
					</p>
				) : null}
				<ModalCancel />
				<Button
					className="rounded-[6px]"
					disabled={isSaving}
					aria-busy={isSaving}
					onClick={() => void submit()}
				>
					<BusyLabel isBusy={isSaving}>{AGE_CONFIRMATION_WORDING.confirm}</BusyLabel>
				</Button>
			</ModalFooter>
		</Modal>
	);
}
