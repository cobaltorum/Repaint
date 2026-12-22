import { useRouter } from "@tanstack/react-router";
import { KeyRound } from "lucide-react";
import { RadioGroup } from "radix-ui";
import { useState, type ComponentProps, type FormEvent, type ReactNode } from "react";

import { Button } from "@/components/ui/Button";
import {
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
	DialogTrigger
} from "@/components/ui/Dialog";
import { forgetSigned } from "@/lib/Signed";
import { cn } from "@/lib/Utils";
import { unlockWriting } from "@/server/Auth";

/**
 * The centred card the sign-in steps sit in, like the dashboard's login.
 *
 * @param props What it holds.
 * @returns The frame.
 */
export function SignInFrame({
	title,
	children
}: {
	readonly title: string;
	readonly children: ReactNode;
}): ReactNode {
	return (
		<main className="grid min-h-dvh place-items-center px-4 py-10">
			<section
				aria-label={title}
				className="grid w-full max-w-[440px] animate-in justify-items-center gap-5 rounded-[14px] bg-card p-6 delay-100 duration-200 fill-mode-backwards fade-in slide-in-from-bottom-3 text-center shadow-[0_0_0_1px_rgb(255_255_255/0.06),0_12px_32px_rgb(0_0_0/0.55)] sm:p-8"
			>
				<img src="/branding/repaint.png" alt="" width={64} height={64} />
				<div className="grid gap-1">
					<h1 className="text-[26px] font-bold tracking-tight">{title}</h1>
					<p className="text-[15px] font-semibold text-subtle">Repaint dev panel</p>
				</div>
				{children}
			</section>
		</main>
	);
}

/**
 * A notice inside a card: an error, or something that needs attention.
 *
 * @param props The message, and whether it's an error.
 * @returns The notice.
 */
export function Notice({
	children,
	tone = "error"
}: {
	readonly children: ReactNode;
	readonly tone?: "error" | "warning";
}): ReactNode {
	return (
		<p
			role="alert"
			className={cn(
				"w-full animate-in rounded-[10px] px-4 py-2.5 text-left text-[15px] duration-200 ease-out-quint fade-in slide-in-from-top-1",
				tone === "error"
					? "bg-destructive/15 text-destructive"
					: "bg-warning/15 text-warning"
			)}
		>
			{children}
		</p>
	);
}

/**
 * Asks for a six-digit authenticator code.
 *
 * @param props What to do with the code, and the button's label.
 * @returns The form.
 */
export function CodeForm({
	submitLabel,
	onCode
}: {
	readonly submitLabel: string;
	/** Checks the code, returning whether it was right. */
	readonly onCode: (code: string) => Promise<boolean>;
}): ReactNode {
	const [code, setCode] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [isChecking, setChecking] = useState(false);

	async function submit(event: FormEvent): Promise<void> {
		event.preventDefault();
		if (code.length !== 6 || isChecking) return;

		setChecking(true);
		setError(null);

		try {
			if (!(await onCode(code))) {
				setError("That code is wrong or was already used. Wait for the next one.");
				setCode("");
			}
		} catch (failure) {
			setError(
				failure instanceof Error ? failure.message : "That didn't work. Try again."
			);
		} finally {
			setChecking(false);
		}
	}

	return (
		<form onSubmit={event => void submit(event)} className="grid w-full gap-3">
			<label htmlFor="code" className="text-left text-[15px] font-semibold">
				Code from your authenticator app
			</label>
			<input
				id="code"
				name="code"
				inputMode="numeric"
				autoComplete="one-time-code"
				pattern="\d{6}"
				maxLength={6}
				required
				// oxlint-disable-next-line jsx-a11y/no-autofocus -- The code is the only thing to do here.
				autoFocus
				value={code}
				onChange={event => setCode(event.target.value.replace(/\D/g, "").slice(0, 6))}
				className="h-14 w-full rounded-[10px] border border-input bg-input/30 text-center font-mono text-[28px] tracking-[0.4em] outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50"
			/>
			{error ? <Notice>{error}</Notice> : null}
			<Button type="submit" size="lg" disabled={code.length !== 6 || isChecking}>
				<KeyRound />
				{isChecking ? "Checking…" : submitLabel}
			</Button>
		</form>
	);
}

/**
 * A page's heading and what it's for.
 *
 * @param props The title, the description, and anything beside them.
 * @returns The heading.
 */
export function PageHeading({
	title,
	children
}: {
	readonly title: string;
	readonly children?: ReactNode;
}): ReactNode {
	return (
		<header className="mb-6">
			<h1 className="text-[30px] font-bold tracking-tight sm:text-4xl">{title}</h1>
			{children ? (
				<p className="mt-2 max-w-3xl text-[16px] text-muted-foreground">{children}</p>
			) : null}
		</header>
	);
}

/**
 * Asks for a code before anything on the page can change something, the first time a session
 * writes. Once it's entered, the rest of the session can write.
 *
 * @param props The session's CSRF token.
 * @returns The prompt.
 */
export function UnlockChanges({ csrfToken }: { readonly csrfToken: string }): ReactNode {
	const router = useRouter();

	return (
		<section className="mb-6 grid gap-3 rounded-[14px] bg-card p-5 sm:max-w-md">
			<h2 className="text-lg font-semibold">Unlock changes</h2>
			<p className="text-[15px] text-muted-foreground">
				Making changes needs one more code. After that, this session can make changes
				until it ends.
			</p>
			<CodeForm
				submitLabel="Unlock changes"
				onCode={async code => {
					const isRight = await unlockWriting({ data: { code, csrfToken } });
					if (isRight) {
						forgetSigned();
						await router.invalidate();
					}

					return isRight;
				}}
			/>
		</section>
	);
}

/**
 * A card that holds one part of a page.
 *
 * @param props What it holds.
 * @returns The card.
 */
export function Card({
	children,
	className
}: {
	readonly children: ReactNode;
	readonly className?: string;
}): ReactNode {
	return (
		<section className={cn("rounded-[14px] bg-card p-4 sm:p-5", className)}>
			{children}
		</section>
	);
}

/**
 * A button that asks before it does something that can't be taken back.
 *
 * @param props What it asks, what the confirming button says, and what it does.
 * @returns The button and its dialog.
 */
export function Confirm({
	title,
	description,
	action,
	isDestructive = false,
	onConfirm,
	...trigger
}: Omit<ComponentProps<typeof Button>, "title"> & {
	readonly title: string;
	readonly description: ReactNode;
	/** The confirming button's label, such as "Revoke". */
	readonly action: string;
	readonly isDestructive?: boolean;
	readonly onConfirm: () => Promise<void>;
}): ReactNode {
	const [isOpen, setOpen] = useState(false);
	const [isBusy, setBusy] = useState(false);

	return (
		<Dialog open={isOpen} onOpenChange={next => !isBusy && setOpen(next)}>
			<DialogTrigger asChild>
				<Button {...trigger} />
			</DialogTrigger>
			<DialogContent
				showCloseButton={false}
				className="rounded-[14px] border-0 bg-background p-6 shadow-[0_24px_64px_rgb(0_0_0/0.5)] sm:max-w-md"
			>
				<DialogHeader className="gap-1.5">
					<DialogTitle className="text-2xl font-bold tracking-tight">
						{title}
					</DialogTitle>
					<DialogDescription className="text-[15.5px]">
						{description}
					</DialogDescription>
				</DialogHeader>
				<div className="flex justify-end gap-2">
					<DialogClose asChild>
						<Button variant="secondary" disabled={isBusy}>
							Cancel
						</Button>
					</DialogClose>
					<Button
						variant={isDestructive ? "destructive" : "default"}
						disabled={isBusy}
						onClick={async () => {
							setBusy(true);

							try {
								await onConfirm();
							} finally {
								setBusy(false);
								setOpen(false);
							}
						}}
					>
						{isBusy ? "Working…" : action}
					</Button>
				</div>
			</DialogContent>
		</Dialog>
	);
}

/**
 * A short explanation under a field's name, for anyone new to the panel.
 *
 * @param props What it says.
 * @returns The hint.
 */
export function Hint({ children }: { readonly children: ReactNode }): ReactNode {
	return <span className="text-[14px] font-normal text-muted-foreground">{children}</span>;
}

/**
 * A few choices side by side, one picked, like the dashboard's.
 *
 * @param props What it's for, the choices, the one picked, and what picking does.
 * @returns The control.
 */
export function Segmented<Value extends string>({
	label,
	value,
	options,
	onChange
}: {
	readonly label: string;
	readonly value: Value;
	readonly options: readonly { readonly value: Value; readonly label: string }[];
	readonly onChange: (value: Value) => void;
}): ReactNode {
	return (
		<RadioGroup.Root
			aria-label={label}
			orientation="horizontal"
			value={value}
			className="inline-flex w-fit flex-wrap gap-1 rounded-[12px] bg-card p-1"
			onValueChange={next => onChange(next as Value)}
		>
			{options.map(option => (
				<RadioGroup.Item
					key={option.value}
					value={option.value}
					className="h-10 rounded-[9px] px-4 text-[15.5px] font-semibold text-muted-foreground transition-colors duration-150 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring data-[state=checked]:bg-secondary data-[state=checked]:text-foreground"
				>
					{option.label}
				</RadioGroup.Item>
			))}
		</RadioGroup.Root>
	);
}
