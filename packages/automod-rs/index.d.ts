/** A message, as far as rules look at it. */
export interface AutomodMessage {
	readonly content: string;
	readonly authorId: string;
	readonly guildId: string;
	readonly channelId: string;

	/** The channel's category, or the channel a thread is in. */
	readonly parentChannelId?: string;

	readonly roleIds: readonly string[];

	/** Whether the author has the Administrator permission. */
	readonly administrator: boolean;

	readonly authorBot: boolean;
	readonly webhook: boolean;

	/** How many different users the message mentions. */
	readonly mentionCount: number;

	readonly roleMentionCount: number;

	/** Whether the message mentions everyone or here. */
	readonly mentionEveryone: boolean;

	readonly attachmentCount: number;
	readonly embedCount: number;

	/** When the message is inspected, in Unix milliseconds. Spam windows and cooldowns use it. */
	readonly timestamp: number;

	/** Whether this is an edit, which spam triggers don't count again. */
	readonly isEdit: boolean;
}

/** A rule that a message matched. */
export interface AutomodMatch {
	/** The rule's index in the compiled configuration. */
	readonly ruleIndex: number;

	/** The indexes of the rule's triggers that matched. */
	readonly triggerIndexes: readonly number[];

	/** What each of those triggers matched, in the same order. */
	readonly triggerValues: readonly string[];
}

export interface AutomodInspection {
	readonly matches: readonly AutomodMatch[];

	/** The indexes of rules with a trigger that ran out of work budget, so may have missed. */
	readonly limitedRuleIndexes: readonly number[];
}

/** What an engine has done since it started, and what's waiting on it. */
export interface AutomodStats {
	readonly inspectedMessages: number;
	readonly matchedRules: number;

	/** Inspections that failed, took too long, or had a trigger run out of work budget. */
	readonly failedInspections: number;

	/** Messages turned away because their guild or thread had too many waiting. */
	readonly rejectedInspections: number;

	/** How many compiled rules are in memory. */
	readonly loadedGuilds: number;

	readonly threadCount: number;

	/** How many jobs are waiting on all threads, and the most that can. */
	readonly queued: number;
	readonly queueCapacity: number;
}

/**
 * Why a call failed:
 *
 * - `invalid`: the configuration can't be compiled.
 * - `overloaded`: too many messages are waiting, or this one took longer than a second.
 * - `failed`: the engine broke. Its rules are gone, so compile them again.
 */
export type AutomodErrorCode = "invalid" | "overloaded" | "failed";

export class AutomodError extends Error {
	private constructor();

	public readonly code: AutomodErrorCode;
}

/** Compiles automod rules and inspects messages on threads of its own. */
export class Automod {
	/** @param options How many threads to start. One for each core by default. */
	public constructor(options?: { readonly threads?: number });

	/**
	 * Compiles one guild's rules. Inspect its messages with the result, and let go of it to free
	 * them.
	 *
	 * @param config The guild's automod configuration, as JSON.
	 */
	public compile(config: string): Promise<AutomodRules>;

	public stats(): AutomodStats;
}

/** One guild's compiled rules, with their spam windows and cooldowns. */
export class AutomodRules {
	private constructor();

	/** Roughly how many bytes the compiled matchers hold. */
	public readonly memoryUsage: number;

	/** Finds the rules that a message matches. A guild's messages are inspected in order. */
	public inspect(message: AutomodMessage): Promise<AutomodInspection>;
}
