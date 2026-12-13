import type {
	DashboardCasePunishment,
	DashboardPunishmentChoice,
	DashboardReviewReply
} from "@repaint/dashboard-contracts";
import { useState, type ReactNode } from "react";

import { Button } from "@/components/ui/Button";

import {
	BusyLabel,
	Field,
	INPUT,
	Modal,
	ModalCancel,
	ModalFooter,
	Select,
	TEXTAREA
} from "./Controls";

/**
 * Runs a change, turning a failure into a reply.
 *
 * @param run The change.
 * @returns How it went.
 */
export async function attempt(
	run: () => Promise<DashboardReviewReply>
): Promise<DashboardReviewReply> {
	try {
		return await run();
	} catch (failure) {
		return {
			done: false,
			message: failure instanceof Error ? failure.message : "That couldn't be done."
		};
	}
}

/**
 * Asks before doing one thing to a case, report, or ban request, saying what happens, and takes a
 * reason where one is asked for.
 */
export function ActionDialog({
	title,
	description,
	children,
	confirmLabel,
	reason,
	onRun,
	onDone,
	onClose
}: {
	/** What it asks. */
	readonly title: string;
	/** What happens, in a sentence or two. */
	readonly description?: string;
	/** Anything else to show, such as what runs. */
	readonly children?: ReactNode;
	/** The button's label, kept while it works so the footer doesn't shift. */
	readonly confirmLabel: string;
	/** A reason to ask for, if any. */
	readonly reason?: { readonly label: string; readonly isRequired: boolean };
	/** Does the thing, with the reason given. */
	readonly onRun: (reason: string | null) => Promise<DashboardReviewReply>;
	/** Hears how it went. */
	readonly onDone: (reply: DashboardReviewReply) => void;
	readonly onClose: () => void;
}) {
	const [text, setText] = useState("");
	const [isSending, setSending] = useState(false);
	const isReasonMissing = Boolean(reason?.isRequired) && !text.trim();

	return (
		<Modal title={title} description={description} onClose={onClose}>
			{children}
			{reason ? (
				<Field label={`${reason.label}${reason.isRequired ? "" : " (optional)"}`}>
					<textarea
						maxLength={1_024}
						rows={3}
						value={text}
						className={TEXTAREA}
						onChange={event => setText(event.target.value)}
					/>
				</Field>
			) : null}
			<ModalFooter>
				<ModalCancel />
				<Button
					className="rounded-[6px]"
					disabled={isSending || isReasonMissing}
					aria-busy={isSending}
					onClick={() => {
						setSending(true);
						void attempt(() => onRun(text.trim() || null)).then(onDone);
					}}
				>
					<BusyLabel isBusy={isSending}>{confirmLabel}</BusyLabel>
				</Button>
			</ModalFooter>
		</Modal>
	);
}

/**
 * Asks how to punish a member: the punishment, the reason, and how long. A punishment the viewer
 * can't give says why.
 */
export function PunishDialog({
	choices,
	description,
	onPunish,
	onDone,
	onClose
}: {
	/** Each punishment, as the viewer may give it. */
	readonly choices: readonly DashboardPunishmentChoice[];
	/** What it says it does, in a sentence or two. */
	readonly description: string;
	readonly onPunish: (data: {
		readonly action: DashboardCasePunishment;
		readonly reason: string | null;
		readonly duration: string | null;
	}) => Promise<DashboardReviewReply>;
	readonly onDone: (reply: DashboardReviewReply) => void;
	readonly onClose: () => void;
}) {
	const firstAllowed = choices.find(choice => choice.blocked === null);
	const [action, setAction] = useState<DashboardCasePunishment | undefined>(
		firstAllowed?.action
	);
	const [reason, setReason] = useState("");
	const [duration, setDuration] = useState("");
	const [isSending, setSending] = useState(false);
	const choice = choices.find(entry => entry.action === action);
	const isReasonMissing = Boolean(choice?.needsReason) && !reason.trim();

	const submit = async () => {
		if (!choice || isReasonMissing) return;

		setSending(true);
		onDone(
			await attempt(() =>
				onPunish({
					action: choice.action,
					reason: reason.trim() || null,
					duration: choice.takesDuration ? duration.trim() || null : null
				})
			)
		);
	};

	return (
		<Modal title="Punish this member?" description={description} onClose={onClose}>
			<Field label="Punishment">
				<Select
					label="Punishment"
					value={action ?? ""}
					className="w-full"
					options={choices.map(entry => ({
						value: entry.action,
						label: entry.blocked
							? `${entry.action}: ${entry.blocked}`
							: entry.action,
						disabled: entry.blocked !== null
					}))}
					onChange={value =>
						setAction(choices.find(entry => entry.action === value)?.action)
					}
				/>
			</Field>
			{choice?.takesDuration ? (
				<Field label="Duration">
					<input
						type="text"
						maxLength={32}
						value={duration}
						className={INPUT}
						placeholder={
							choice.defaultDuration
								? `Default: ${choice.defaultDuration}`
								: "Permanent, or for example: 7d"
						}
						onChange={event => setDuration(event.target.value)}
					/>
				</Field>
			) : null}
			<Field label={`Reason${choice?.needsReason ? "" : " (optional)"}`}>
				<textarea
					maxLength={1_024}
					rows={3}
					value={reason}
					className={TEXTAREA}
					onChange={event => setReason(event.target.value)}
				/>
			</Field>
			<ModalFooter>
				<ModalCancel />
				<Button
					className="rounded-[6px]"
					disabled={!choice || isReasonMissing || isSending}
					aria-busy={isSending}
					onClick={() => void submit()}
				>
					<BusyLabel isBusy={isSending}>{choice?.action ?? "Punish"}</BusyLabel>
				</Button>
			</ModalFooter>
		</Modal>
	);
}

/**
 * Lists the actions a verdict touches.
 */
export function ActionList({
	title,
	items,
	empty
}: {
	/** What happens to them. */
	readonly title: string;
	/** The actions, in words. */
	readonly items: readonly string[];
	/** What to say when there are none. */
	readonly empty?: string;
}) {
	return (
		<section className="grid gap-1.5">
			<h3 className="text-[15.5px] font-semibold">{title}</h3>
			{items.length ? (
				<ul className="grid list-disc gap-1 pl-5 text-[15.5px] text-muted-foreground">
					{items.map((item, index) => (
						<li key={`${item}-${index}`}>{item}</li>
					))}
				</ul>
			) : (
				<p className="text-[15.5px] text-muted-foreground">{empty ?? "None."}</p>
			)}
		</section>
	);
}

/**
 * Offers to close a report or case after a punishment, so it's one click away, without closing it
 * on its own: a moderator may want to keep watching.
 */
export function CloseOffer({
	question,
	closeLabel,
	onClose,
	onKeep
}: {
	/** What closing does, asked as a question. */
	readonly question: string;
	/** The close button's label. */
	readonly closeLabel: string;
	/** Closes it, through its usual confirmation. */
	readonly onClose: () => void;
	/** Dismisses the offer. */
	readonly onKeep: () => void;
}) {
	return (
		<div
			role="status"
			className="flex flex-wrap items-center gap-3 rounded-[10px] bg-card px-5 py-3.5"
		>
			<p className="flex-1 text-[15.5px]">{question}</p>
			<div className="flex gap-2">
				<Button className="rounded-[6px]" onClick={onClose}>
					{closeLabel}
				</Button>
				<Button variant="secondary" className="rounded-[6px]" onClick={onKeep}>
					Keep open
				</Button>
			</div>
		</div>
	);
}
