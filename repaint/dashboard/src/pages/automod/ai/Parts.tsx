import { ScanConditionSchema, SCAN_VARIABLE_DEFINITIONS } from "@repaint/config/detection";
import type { ReactNode } from "react";
import { CountInput } from "@/components/settings/Inputs";
import { Switch } from "@/components/ui/Switch";
import { useDraft } from "@/lib/Draft";
import { ExpressionField } from "@/pages/commands/editor/Fields";
import { Labeled } from "@/pages/moderation/Shared";
import { Row } from "../Shared";

/** The AI Auto Moderation page, as a parent in a subpage's heading. */
export const AI_PARENT = [{ label: "AI Auto Moderation", path: "ai" }] as const;

/**
 * The draft's AI Auto Moderation settings, and a way to change them.
 */
export function useDetection() {
	const { draft, update } = useDraft();

	return {
		detection: draft.detection,
		change: (edit: (detection: typeof draft.detection) => void) =>
			update(config => edit(config.detection))
	};
}

/**
 * A card of setting rows.
 */
export function Card({ children }: { readonly children: ReactNode }) {
	return <div className="grid gap-5 rounded-[10px] bg-card px-5 py-4">{children}</div>;
}

/**
 * A row with a whole-number box.
 */
export function NumberRow({
	title,
	description,
	value,
	minimum,
	maximum,
	onChange
}: {
	readonly title: string;
	readonly description?: string;
	readonly value: number;
	readonly minimum: number;
	readonly maximum: number;
	readonly onChange: (value: number) => void;
}) {
	return (
		<Row title={title} description={description}>
			<CountInput
				label={title}
				value={value}
				minimum={minimum}
				maximum={maximum}
				onChange={onChange}
			/>
		</Row>
	);
}

/**
 * A row with a switch.
 */
export function SwitchRow({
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
		<Row title={title} description={description}>
			<Switch checked={checked} aria-label={title} onCheckedChange={onChange} />
		</Row>
	);
}

/**
 * A condition on which messages something applies to, such as `member.joined_hours < 24`.
 */
export function ConditionField({
	title,
	description,
	value,
	onChange
}: {
	readonly title: string;
	readonly description: string;
	readonly value: string;
	readonly onChange: (value: string) => void;
}) {
	const checked = ScanConditionSchema.safeParse(value);

	return (
		<Labeled title={title} description={description}>
			<ExpressionField
				label={title}
				value={value}
				variables={SCAN_VARIABLE_DEFINITIONS}
				placeholder="member.joined_hours < 24"
				error={checked.success ? undefined : checked.error.issues[0]?.message}
				onChange={onChange}
			/>
		</Labeled>
	);
}

/** What each whole step of Jev's 0 to 4 evidence scale means. */
const EVIDENCE: Readonly<Record<number, string>> = {
	0: "a hint",
	1: "weak evidence",
	2: "moderate evidence",
	3: "clear evidence",
	4: "overwhelming evidence"
};

/** Jev's evidence scale in half steps, each with what it means. */
export const CUTOFFS = [0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4].map(value => ({
	value: String(value),
	label: `${value} of 4, ${EVIDENCE[Math.floor(value)]}`
}));
