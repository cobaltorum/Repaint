import { useDeferredValue, useEffect, useState, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { ChevronRight, Search } from "lucide-react";
import { slugify } from "@/docs/Headings";
import { PAGES } from "@/docs/Navigation";
import {
	COMMAND_GROUPS,
	COMMAND_NOTES,
	COMMANDS,
	commandTitle,
	type BuiltInCommand,
	type CommandOption
} from "@/docs/Reference";
import limits from "@/docs/reference/limits.json";
import signals from "@/docs/reference/signals.json";
import variables from "@/docs/reference/variables.json";
import { Table } from "./Prose";

/** What Discord calls each permission, where its name in the API differs from the one people see. */
const PERMISSIONS: Readonly<Record<string, string>> = {
	BanMembers: "Ban Members",
	KickMembers: "Kick Members",
	ManageChannels: "Manage Channels",
	ManageGuild: "Manage Server",
	ManageMessages: "Manage Messages",
	ManageNicknames: "Manage Nicknames",
	ModerateMembers: "Timeout Members"
};

/** What an argument takes, by Discord's number for it. */
const TYPES: Readonly<Record<number, string>> = {
	3: "Text",
	4: "Whole number",
	5: "Yes or no",
	6: "User",
	7: "Channel",
	8: "Role",
	10: "Number",
	11: "File"
};

/**
 * Who can run a command until a server changes it.
 */
function permissionOf(command: BuiltInCommand): string {
	return (
		command.permissions.map(permission => PERMISSIONS[permission] ?? permission).join(", ") ||
		"Everyone"
	);
}

/**
 * Every built-in command by what it's for, each leading to its own page.
 */
export function CommandIndex() {
	return COMMAND_GROUPS.map(group => (
		<section key={group.title}>
			<h2 id={slugify(group.title)}>{group.title}</h2>
			<ul className="docs-plain mt-4 divide-y border-y">
				{group.commands.map(name => {
					const command = COMMANDS.find(entry => entry.name === name)!;

					return (
						<li key={name}>
							<Link
								to="/docs/$"
								params={{ _splat: `commands/${slugify(name)}` }}
								className="group grid gap-x-6 gap-y-0.5 rounded-[8px] py-3.5 transition-colors sm:grid-cols-[minmax(0,260px)_1fr_auto]"
							>
								<span className="font-semibold text-foreground group-hover:text-mist">
									{commandTitle(command)}
								</span>
								<span className="text-muted-foreground">
									{command.description}
								</span>
								<span className="text-[15px] text-subtle sm:text-right">
									{command.isOffByDefault || COMMAND_NOTES[name]?.turnOn
										? "Off by default"
										: "On"}
								</span>
							</Link>
						</li>
					);
				})}
			</ul>
		</section>
	));
}

/**
 * A command's own page: how to run it, what it takes, and what to know about it.
 */
export function CommandPage({ command }: { readonly command: BuiltInCommand }) {
	const details = COMMAND_NOTES[command.name]!;
	const guide = PAGES.find(page => page.slug === details.guide)!;
	const messageUsage = details.messageUsage ?? command.messageUsage;
	const groups = command.options.some(option => option.options?.length)
		? flattenOptions(command.options)
		: [{ path: "", options: command.options }];

	return (
		<>
			<dl className="my-7 grid gap-x-10 gap-y-5 rounded-[14px] bg-card px-6 py-5 sm:grid-cols-3">
				<Fact title="Who can run it">
					{command.name === "list-infractions" ||
					permissionOf(command) === "Everyone"
						? "Everyone"
						: `Members with ${permissionOf(command)}`}
				</Fact>
				<Fact title="Default">
					{details.turnOn ? `Off. Turn it on under ${details.turnOn}` : "On"}
				</Fact>
				<Fact title="Aliases">
					{command.aliases.length
						? command.aliases.map(alias => `!${alias}`).join(", ")
						: "None"}
				</Fact>
			</dl>
			<h2 id="usage">Usage</h2>
			<Usage title={command.isMenu ? "From a message" : "As a slash command"}>
				{command.slashUsage}
			</Usage>
			{messageUsage.length > 0 && <Usage title="As a message">{messageUsage}</Usage>}
			<p>
				{"<> is required and [] is optional, as your server starts out."} Some settings
				change that, such as whether a punishment needs a reason.
			</p>
			{groups.some(group => group.options.length > 0) && (
				<>
					<h2 id="arguments">Arguments</h2>
					{groups
						.filter(group => group.options.length > 0)
						.map(group => (
							<div key={group.path}>
								{group.path && (
									<h3
										id={slugify(group.path)}
									>{`/${command.name} ${group.path}`}</h3>
								)}
								<OptionTable options={group.options} />
							</div>
						))}
				</>
			)}
			{command.examples.filter(Boolean).length > 0 && (
				<>
					<h2 id="examples">Examples</h2>
					<Usage>
						{command.examples
							.filter(Boolean)
							.map(
								example =>
									`${command.messageUsage.length ? "!" : "/"}${command.name} ${example}`
							)}
					</Usage>
				</>
			)}
			<h2 id="good-to-know">Good to know</h2>
			<ul>
				{details.notes.map(note => (
					<li key={note}>{note}</li>
				))}
				<li>
					To learn more, see{" "}
					<Link to={`/docs/${guide.slug}` as "/"}>{guide.title}</Link>.
				</li>
				<li>
					You can change the replies under{" "}
					<Link to={"/docs/messages/responses" as "/"}>Responses</Link>, and the
					aliases under{" "}
					<Link to={"/docs/commands/using-commands" as "/"}>Commands</Link>.
				</li>
			</ul>
		</>
	);
}

/**
 * One fact about a command.
 */
function Fact({ title, children }: { readonly title: string; readonly children: ReactNode }) {
	return (
		<div>
			<dt className="text-[14.5px] text-subtle">{title}</dt>
			<dd className="mt-0.5 leading-[1.45] font-semibold text-foreground">{children}</dd>
		</div>
	);
}

/**
 * Lines to type, as code.
 */
function Usage({
	title,
	children
}: {
	readonly title?: string;
	readonly children: readonly string[];
}) {
	return (
		<>
			{title && <p className="mt-5 font-semibold text-foreground">{title}</p>}
			<pre className="mt-2.5 rounded-[12px] border bg-topbar px-5 py-4 font-mono text-[14.5px] leading-[1.75] break-words whitespace-pre-wrap text-foreground">
				{children.join("\n")}
			</pre>
		</>
	);
}

/**
 * Lists a command's subcommands that take arguments, with the arguments of each.
 *
 * @param options The command's options.
 * @param path The subcommands leading here.
 * @returns Each subcommand's path and arguments.
 */
function flattenOptions(
	options: readonly CommandOption[],
	path = ""
): { path: string; options: readonly CommandOption[] }[] {
	return options.flatMap(option => {
		const here = `${path} ${option.name}`.trim();

		return option.type === 2
			? flattenOptions(option.options ?? [], here)
			: [{ path: here, options: option.options ?? [] }];
	});
}

/**
 * A command's arguments: what each takes, and whether it's needed.
 */
function OptionTable({ options }: { readonly options: readonly CommandOption[] }) {
	return (
		<Table>
			<thead>
				<tr>
					<th scope="col">Argument</th>
					<th scope="col">Takes</th>
					<th scope="col">What it's for</th>
				</tr>
			</thead>
			<tbody>
				{options.map(option => (
					<tr key={option.name}>
						<td>
							<code className="whitespace-nowrap">{option.name}</code>
							{option.required && (
								<span className="block text-[14px] text-warning">
									Required
								</span>
							)}
						</td>
						<td>{option.choices?.join(", ") ?? TYPES[option.type] ?? "Text"}</td>
						<td>{option.description}</td>
					</tr>
				))}
			</tbody>
		</Table>
	);
}

/** The units shown beside a limit. The others are in its name. */
const TIMES = new Set(["days", "hours", "minutes"]);

/**
 * Plan limits side by side.
 */
export function Limits({
	only
}: {
	/** Their keys, separated by spaces. Left out, all of them. */ readonly only?: string;
}) {
	return (
		<Table>
			<thead>
				<tr>
					<th scope="col">Limit</th>
					<th scope="col">Swatch (free)</th>
					<th scope="col">Palette</th>
				</tr>
			</thead>
			<tbody>
				{(only?.split(/\s+/) ?? limits.map(limit => limit.key)).map(key => {
					const limit = limits.find(entry => entry.key === key);
					if (!limit) throw new Error(`There's no plan limit called ${key}.`);

					return (
						<tr key={key}>
							<td>{limit.label}</td>
							{limit.values.map((value, index) => (
								<td key={index} className="tabular-nums">
									{value}
									{TIMES.has(limit.unit) &&
										value !== "No limit" &&
										` ${limit.unit}`}
								</td>
							))}
						</tr>
					);
				})}
			</tbody>
		</Table>
	);
}

/**
 * The built-in signals from one source, with what each starts as.
 */
export function Signals({ source }: { readonly source: "Content" | "Report" | "Risk" }) {
	return (
		<Table>
			<thead>
				<tr>
					<th scope="col">Signal</th>
					<th scope="col">Weight</th>
					<th scope="col">Counts for</th>
				</tr>
			</thead>
			<tbody>
				{signals
					.filter(signal => signal.source === source)
					.map(signal => (
						<tr key={signal.kind}>
							<td>
								{signal.label}
								<code className="mt-0.5 block w-fit">{signal.kind}</code>
							</td>
							<td className="tabular-nums">{signal.weight}</td>
							<td>
								{signal.hours < 48
									? `${signal.hours} ${signal.hours === 1 ? "hour" : "hours"}`
									: `${signal.hours / 24} days`}
							</td>
						</tr>
					))}
			</tbody>
		</Table>
	);
}

/** A variable, as the reference lists it. */
interface Variable {
	readonly name: string;
	readonly type: string;
	readonly description: string;
	readonly isNullable: boolean;
}

/** The variables every message has, which other sets leave out. */
const COMMON = new Set(variables.common.map(variable => variable.name));

/**
 * The variables one place has.
 */
export function Variables({ of }: { readonly of: keyof typeof variables }) {
	const list: readonly Variable[] = variables[of];

	return (
		<VariableTable
			variables={
				of === "common" ? list : list.filter(variable => !COMMON.has(variable.name))
			}
		/>
	);
}

/**
 * A table of variables.
 */
function VariableTable({ variables }: { readonly variables: readonly Variable[] }) {
	return (
		<Table>
			<thead>
				<tr>
					<th scope="col">Variable</th>
					<th scope="col">What it holds</th>
				</tr>
			</thead>
			<tbody>
				{variables.map(variable => (
					<tr key={variable.name}>
						<td>
							<code>{variable.name}</code>
						</td>
						<td>
							{variable.description}
							<span className="block text-[14px] text-subtle">
								{variable.type}
								{variable.isNullable && ", can be empty"}
							</span>
						</td>
					</tr>
				))}
			</tbody>
		</Table>
	);
}

/** Every message a server can change, with places into the list of variables they share. */
interface MessageReference {
	readonly variables: readonly Variable[];
	readonly responses: readonly {
		readonly key: string;
		readonly label: string;
		readonly type: string;
		readonly variables: readonly number[];
	}[];
}

/**
 * Finds a message and lists the variables only it has.
 */
export function MessageVariables() {
	const [reference, setReference] = useState<MessageReference | null>(null);
	const [hasFailed, setFailed] = useState(false);
	const [search, setSearch] = useState("ban done");
	const [chosen, setChosen] = useState<string | null>(null);
	const query = useDeferredValue(search)
		.toLowerCase()
		.split(/[\s._]+/)
		.filter(Boolean);

	// The list is large, so it's only fetched by the page that shows it.
	useEffect(() => {
		import("@/docs/reference/responses.json").then(
			module => setReference(module.default as MessageReference),
			() => setFailed(true)
		);
	}, []);

	const found =
		reference?.responses.filter(response => {
			const text = `${response.label} ${response.key}`.toLowerCase();

			return query.every(word => text.includes(word));
		}) ?? [];

	return (
		<div className="my-7">
			<label className="relative block">
				<span className="sr-only">Find a message</span>
				<Search
					aria-hidden="true"
					className="pointer-events-none absolute top-1/2 left-4 size-5 -translate-y-1/2 text-subtle"
				/>
				<input
					type="search"
					value={search}
					onChange={event => setSearch(event.target.value)}
					placeholder="Find a message, such as mute DM"
					className="h-12 w-full rounded-[10px] bg-input pr-4 pl-12 text-[17px] text-foreground placeholder:text-subtle"
				/>
			</label>
			<p role="status" className="mt-3 text-[15px] text-subtle">
				{hasFailed
					? "The list couldn't be loaded. Reload the page to try again."
					: !reference
						? "Loading the list…"
						: `${found.length} of ${reference.responses.length} messages${found.length > 12 ? ", the first 12 shown" : ""}`}
			</p>
			<ul className="docs-plain mt-2 divide-y border-y empty:hidden">
				{found.slice(0, 12).map(response => {
					const isOpen = (chosen ?? found[0]?.key) === response.key;

					return (
						<li key={response.key}>
							<button
								type="button"
								aria-expanded={isOpen}
								onClick={() => setChosen(isOpen ? "" : response.key)}
								className="flex w-full cursor-pointer items-center gap-3 py-3 text-left"
							>
								<ChevronRight
									aria-hidden="true"
									className={`size-4 shrink-0 text-subtle transition-transform duration-200 ease-out-quint ${isOpen ? "rotate-90" : ""}`}
								/>
								<span className="min-w-0 flex-1 font-semibold text-foreground">
									{response.label}
								</span>
								<code className="max-sm:hidden">{response.key}</code>
							</button>
							<div className="docs-fold" data-open={isOpen} inert={!isOpen}>
								<div className="overflow-hidden">
									{response.variables.length ? (
										<VariableTable
											variables={response.variables.map(
												place => reference!.variables[place]!
											)}
										/>
									) : (
										<p className="pb-4 pl-7">
											Only the variables every message has.
										</p>
									)}
								</div>
							</div>
						</li>
					);
				})}
			</ul>
		</div>
	);
}
