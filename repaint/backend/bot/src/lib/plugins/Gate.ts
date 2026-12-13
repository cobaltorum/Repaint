import {
	DetectionConfig,
	GapInput,
	PluginKindDeclaration,
	SignalInput,
	isKindOf,
	pluginEvidenceSchema,
	storedPluginFields,
	activePluginApps,
	pluginManifestSchema
} from "@repaint/config";
import { DetectionGapReason, DetectionSubjectType } from "@repaint/database";
import {
	PluginBatch,
	PluginSignalOutcome,
	CasesOutcome,
	ManifestOutcome,
	PluginBatchSchema,
	PluginCallRequest,
	PluginCase,
	PluginCasePage,
	PluginHeartbeat,
	PluginMe,
	PluginRate,
	PluginReply,
	SignalsOutcome,
	batchProblems
} from "@repaint/plugins";
import { z } from "zod";
import { parseDuration } from "@repaint/utils/duration";
import { SignalResult } from "@lib/detection/Types.js";
import { PluginKeyRecord, PluginStore } from "@lib/plugins/Store.js";

/**
 * A minute, in milliseconds.
 */
const MINUTE_MS = 60_000;

/**
 * How many members a server's plugin signals may have looked up from Discord in a minute.
 */
export const LOOKUPS_PER_MINUTE = 60;

/**
 * Counts each server's lookups of members Repaint doesn't hold, a minute at a time. An app names
 * members by the hundred, so only so many are asked about.
 */
export class LookupBudget {
	/**
	 * The minute being counted.
	 */
	private _minute = 0;

	/**
	 * Each server's lookups this minute.
	 */
	private readonly _spent = new Map<string, number>();

	/**
	 * The current time, in milliseconds.
	 */
	private readonly _now: () => number;

	/**
	 * @param now The current time, in milliseconds.
	 */
	public constructor(now: () => number) {
		this._now = now;
	}

	/**
	 * Takes a lookup.
	 *
	 * @param guildId The server.
	 * @returns Whether one was left.
	 */
	public take(guildId: string): boolean {
		const minute = Math.floor(this._now() / MINUTE_MS);

		if (minute !== this._minute) {
			this._minute = minute;
			this._spent.clear();
		}

		const spent = this._spent.get(guildId) ?? 0;

		if (spent >= LOOKUPS_PER_MINUTE) return false;

		this._spent.set(guildId, spent + 1);

		return true;
	}
}

/**
 * A server's connected app.
 */
type App = DetectionConfig["plugins"]["apps"][number];

/**
 * A check an app couldn't make, as sent.
 */
type SentGap = PluginBatch["signals"][number]["gaps"][number];

/**
 * The most evidence schemas kept built.
 */
const MAX_SHAPES = 1_000;

/**
 * Each gap reason an app sends, as detection keeps it.
 */
const GAP_REASONS: Record<SentGap["reason"], DetectionGapReason> = {
	timeout: DetectionGapReason.Timeout,
	unavailable: DetectionGapReason.Unavailable,
	unsupported: DetectionGapReason.Unsupported,
	over_budget: DetectionGapReason.OverBudget,
	missing_permission: DetectionGapReason.MissingPermission,
	failed: DetectionGapReason.Failed
};

/**
 * Names what an app couldn't check.
 *
 * @param appId The app.
 * @param input The app's own word for it, or none for the app as a whole.
 * @returns The input's name.
 */
export function pluginInput(appId: string, input?: string): string {
	return input ? `plugin.${appId}.${input}` : `plugin.${appId}`;
}

/**
 * A batch checked against the server: each signal ready to submit or rejected, and its gaps.
 */
export interface Prepared {
	/** Each signal, in the order sent. */
	readonly signals: readonly (
		| { readonly key: string; readonly input: SignalInput }
		| { readonly key: string; readonly rejected: string }
	)[];

	/** The batch's gaps. */
	readonly gaps: readonly GapInput[];
}

/**
 * Checks an app's signals against what the server turned on and the key may send, and against the
 * fields of the kind's version they were made for.
 */
export class PluginIntake {
	/**
	 * Evidence schemas, by the fields they're built from.
	 */
	private readonly _shapes = new Map<string, z.ZodType<Record<string, unknown>>>();

	/**
	 * Says what became of a signal.
	 *
	 * @param key The signal's retry key.
	 * @param result What detection did with it.
	 * @returns The outcome.
	 */
	public static outcome(key: string, result: SignalResult): PluginSignalOutcome {
		switch (result.status) {
			case "stored":
			case "stored_without_content":
				return { key, status: "stored" };
			case "rejected":
				return { key, status: "rejected", reason: result.reason };
			default:
				return { key, status: result.status };
		}
	}

	/**
	 * Prepares a batch.
	 *
	 * @param app The app.
	 * @param allowed The kinds the key may send. Empty allows all.
	 * @param batch The batch.
	 * @param findVersion Finds a version of a kind signals may still be made for.
	 * @returns The prepared batch.
	 */
	public async prepare(
		app: App,
		allowed: readonly string[],
		batch: PluginBatch,
		findVersion: (kind: string, version: number) => Promise<PluginKindDeclaration | null>
	): Promise<Prepared> {
		const declared = new Map<string, Promise<PluginKindDeclaration | null>>();
		const on = new Set(app.kinds.map(kind => kind.kind));
		const signals: Prepared["signals"][number][] = [];

		for (const sent of batch.signals) {
			const reject = (rejected: string) => signals.push({ key: sent.key, rejected });

			if (!isKindOf(app.id, sent.kind)) {
				reject("That kind isn't this app's.");
				continue;
			}
			if (allowed.length && !allowed.includes(sent.kind)) {
				reject("This key may not send that kind.");
				continue;
			}
			if (!on.has(sent.kind)) {
				reject("The server hasn't turned that kind on.");
				continue;
			}

			const name = `${sent.kind}@${sent.version}`;
			const version = declared.get(name) ?? findVersion(sent.kind, sent.version);

			declared.set(name, version);

			const declaration = await version;

			if (!declaration) {
				reject("That version of the kind isn't declared, or is too old.");
				continue;
			}

			const evidence = this._shape(declaration).safeParse(sent.evidence);

			if (!evidence.success) {
				const field = evidence.error.issues[0]?.path.join(".");

				reject(`The evidence doesn't match the kind${field ? ` at ${field}` : ""}.`);
				continue;
			}

			signals.push({
				key: sent.key,
				input: {
					kind: sent.kind,
					subject: { type: DetectionSubjectType.Member, id: sent.member },
					related: sent.related.map(id => ({
						type: DetectionSubjectType.Member,
						id
					})),
					confidence: sent.confidence,
					...storedPluginFields(declaration.fields, evidence.data),
					observedAt: sent.observed_at ? new Date(sent.observed_at) : undefined,
					expiresAt: sent.expires_at ? new Date(sent.expires_at) : undefined,
					idempotencyKey: sent.key,
					kindVersion: sent.version,
					gaps: sent.gaps.map(gap => ({
						input: pluginInput(app.id, gap.input),
						reason: GAP_REASONS[gap.reason]
					}))
				}
			});
		}

		return {
			signals,
			gaps: batch.gaps.map(gap => ({
				input: pluginInput(app.id, gap.input),
				reason: GAP_REASONS[gap.reason],
				subject: { type: DetectionSubjectType.Member, id: gap.member },
				observedAt: gap.observed_at ? new Date(gap.observed_at) : undefined
			}))
		};
	}

	/**
	 * Finds the evidence schema of a kind's version, building it once.
	 *
	 * @param declaration The kind's version.
	 * @returns The schema.
	 */
	private _shape(declaration: PluginKindDeclaration): z.ZodType<Record<string, unknown>> {
		const name = JSON.stringify(declaration.fields);
		const known = this._shapes.get(name);

		if (known) return known;

		const shape = pluginEvidenceSchema(declaration.fields);
		const [oldest] = this._shapes.keys();

		if (oldest !== undefined && this._shapes.size >= MAX_SHAPES) this._shapes.delete(oldest);

		this._shapes.set(name, shape);

		return shape;
	}
}

/**
 * The most problems a manifest's answer lists.
 */
const MAX_PROBLEMS = 20;

/**
 * What the gate knows of a server.
 */
export interface PluginServer {
	/** Whether AI Auto Moderation is on. */
	readonly detection: boolean;

	/** Its plugin settings. */
	readonly plugins: DetectionConfig["plugins"];

	/** Its tier's plugin app limit. */
	readonly appLimit: number;

	/** Its tier's requests a minute. */
	readonly requestLimit: number;
}

/**
 * Something about a plugin worth a server's Error Log.
 */
export type PluginProblem = "plugin_key_dead" | "plugin_rate_limited";

/**
 * What the gate works with.
 */
export interface PluginGateDependencies {
	/** The plugin store. */
	readonly store: PluginStore;

	/** Reads a server this process holds, or null for one it doesn't. */
	server(guildId: string): Promise<PluginServer | null>;

	/** The apps the instance registered. */
	registered(): ReadonlySet<string>;

	/** Counts a request under a name, for a while, and gives the count. */
	count(name: string, lastsMs: number): Promise<number>;

	/** How long an older kind version is still accepted. */
	graceMs(): number;

	/** Submits an app's signals and gaps to detection. */
	submit(
		guildId: string,
		appId: string,
		observation: { signals: readonly SignalInput[]; gaps: readonly GapInput[] }
	): Promise<{ signals: readonly SignalResult[]; rejectedGaps: number }>;

	/** Reads the cases an app's signals are in. */
	readonly cases: {
		list(guildId: string, appId: string, after: string | null): Promise<PluginCasePage>;
		read(guildId: string, appId: string, caseId: number): Promise<PluginCase | null>;
	};

	/** Reports a problem to the server's Error Log. */
	report(guildId: string, code: PluginProblem, operation: string): void;

	/** The current time, in milliseconds. */
	now(): number;
}

/**
 * A call let through, or why it wasn't.
 */
export type Admission =
	| {
			readonly status: "ok";
			readonly guildId: string;
			readonly key: PluginKeyRecord;
			readonly server: PluginServer;
			readonly app: App;
			readonly rate: PluginRate;
	  }
	| Extract<PluginReply<never>, { status: "refused" }>;

/**
 * Answers the Plugin API's calls. Every call's key is checked, its app must still be connected,
 * and the server's and the key's requests a minute are counted.
 */
export class PluginGate {
	/**
	 * Checks signals against their kinds.
	 */
	private readonly _intake = new PluginIntake();

	/**
	 * What the gate works with.
	 */
	private readonly _dependencies: PluginGateDependencies;

	/**
	 * @param dependencies What the gate works with.
	 */
	public constructor(dependencies: PluginGateDependencies) {
		this._dependencies = dependencies;
	}

	/**
	 * Checks a call's key, app, and rate.
	 *
	 * @param call The call.
	 * @returns The admission.
	 */
	public async admit(call: PluginCallRequest): Promise<Admission> {
		const refused = { status: "refused", reason: "unauthorized" } as const;
		const found = await this._dependencies.store.authenticate(call.key, call.ip);

		// The call is routed by the server it names, so that must be the key's own.
		if (found.status === "unknown" || found.guildId !== call.guildId) return refused;

		if (found.status !== "ok") {
			// Only someone who holds the secret gets this far.
			this._dependencies.report(
				found.guildId,
				"plugin_key_dead",
				`Use the plugin key "${found.key.name}" of ${found.key.appId}.`
			);

			return refused;
		}

		const server = await this._dependencies.server(found.guildId);

		if (!server) return refused;

		const { key } = found;
		const app = activePluginApps({ plugins: server.plugins }, server.appLimit).find(
			entry => entry.id === key.appId
		);

		if (!app || (!app.id.startsWith("own.") && !this._dependencies.registered().has(app.id)))
			return { status: "refused", reason: "not_connected" };

		const now = this._dependencies.now();
		const minute = Math.floor(now / MINUTE_MS);
		const resetSeconds = Math.ceil(((minute + 1) * MINUTE_MS - now) / 1_000);
		const keyLimit = Math.min(
			key.requestsPerMinute ?? server.requestLimit,
			server.requestLimit
		);
		const report = () =>
			this._dependencies.report(
				found.guildId,
				"plugin_rate_limited",
				`Take calls from the plugin app ${app.id}.`
			);
		const spent = await this._dependencies.count(
			`${found.guildId}:${key.id}:${minute}`,
			2 * MINUTE_MS
		);

		// A key past its own limit takes nothing from the server's.
		if (spent > keyLimit) {
			report();

			return {
				status: "refused",
				reason: "rate_limited",
				rate: { limit: keyLimit, remaining: 0, resetSeconds }
			};
		}

		const total = await this._dependencies.count(`${found.guildId}:${minute}`, 2 * MINUTE_MS);

		if (total > server.requestLimit) {
			report();

			return {
				status: "refused",
				reason: "rate_limited",
				rate: { limit: server.requestLimit, remaining: 0, resetSeconds }
			};
		}

		const ofKey = keyLimit - spent;
		const ofServer = server.requestLimit - total;

		return {
			status: "ok",
			guildId: found.guildId,
			key,
			server,
			app,
			rate: {
				limit: ofKey <= ofServer ? keyLimit : server.requestLimit,
				remaining: Math.min(ofKey, ofServer),
				resetSeconds
			}
		};
	}

	/**
	 * Lists the cases the app's signals are in, or reads one.
	 *
	 * @param call The call.
	 * @returns The reply.
	 */
	public async cases(
		call: PluginCallRequest & {
			readonly after: string | null;
			readonly caseId: number | null;
		}
	): Promise<PluginReply<CasesOutcome>> {
		const admitted = await this.admit(call);

		if (admitted.status !== "ok") return admitted;

		const { guildId, app, rate } = admitted;
		const body: CasesOutcome = call.caseId
			? ((await this._dependencies.cases.read(guildId, app.id, call.caseId)) ?? {
					missing: true
				})
			: await this._dependencies.cases.list(guildId, app.id, call.after);

		return { status: "ok", rate, body };
	}

	/**
	 * Hears that the app is running.
	 *
	 * @param call The call.
	 * @returns The reply.
	 */
	public async heartbeat(call: PluginCallRequest): Promise<PluginReply<PluginHeartbeat>> {
		const admitted = await this.admit(call);

		if (admitted.status !== "ok") return admitted;

		await this._dependencies.store.heard(admitted.guildId, admitted.app.id);

		return { status: "ok", rate: admitted.rate, body: { heard: true } };
	}

	/**
	 * Takes a batch of signals and gaps. Each signal is answered for; nothing is stored while the
	 * server's AI Auto Moderation is off.
	 *
	 * @param call The call.
	 * @returns The reply.
	 */
	public async signals(
		call: PluginCallRequest & { readonly batch?: unknown }
	): Promise<PluginReply<SignalsOutcome>> {
		const admitted = await this.admit(call);

		if (admitted.status !== "ok") return admitted;

		const { guildId, key, server, app, rate } = admitted;
		const parsed = PluginBatchSchema.safeParse(call.batch);

		if (!parsed.success)
			return { status: "ok", rate, body: { problems: batchProblems(parsed.error) } };

		const { store } = this._dependencies;
		const prepared = await this._intake.prepare(
			app,
			key.kinds,
			parsed.data,
			(kind, version) =>
				store.acceptedVersion(
					guildId,
					app.id,
					kind,
					version,
					this._dependencies.graceMs()
				)
		);
		const inputs = prepared.signals.flatMap(signal =>
			"input" in signal ? [signal.input] : []
		);

		// Heard before anything is stored, so a case its own signal opens doesn't call it quiet.
		await store.heard(guildId, app.id);

		const result =
			server.detection && (inputs.length || prepared.gaps.length)
				? await this._dependencies.submit(guildId, app.id, {
						signals: inputs,
						gaps: prepared.gaps
					})
				: null;
		let next = 0;
		const outcomes = prepared.signals.map(signal => {
			if (!("input" in signal))
				return {
					key: signal.key,
					status: "rejected" as const,
					reason: signal.rejected
				};

			const stored = result?.signals[next++] ?? { status: "disabled" as const };

			return PluginIntake.outcome(signal.key, stored);
		});

		await store.heard(guildId, app.id, {
			accepted: outcomes.filter(outcome => outcome.status === "stored").length,
			refused: outcomes.filter(
				outcome => outcome.status === "rejected" || outcome.status === "refused"
			).length
		});

		return {
			status: "ok",
			rate,
			body: {
				signals: outcomes,
				gaps: result ? prepared.gaps.length - result.rejectedGaps : 0
			}
		};
	}

	/**
	 * Says whose the key is, and the kinds the app declares in the server.
	 *
	 * @param call The call.
	 * @returns The reply.
	 */
	public async me(call: PluginCallRequest): Promise<PluginReply<PluginMe>> {
		const admitted = await this.admit(call);

		if (admitted.status !== "ok") return admitted;

		const { guildId, key, server, app, rate } = admitted;
		const declared = await this._dependencies.store.currentKinds(guildId, app.id);
		// A plugin kind counts for exactly as long as the server's own entry for it says.
		const on = new Map(app.kinds.map(kind => [kind.kind, parseDuration(kind.expires_after)]));

		return {
			status: "ok",
			rate,
			body: {
				server: guildId,
				app: app.id,
				key: {
					id: key.id,
					name: key.name,
					expiresAt: key.expiresAt?.toISOString() ?? null
				},
				detection: server.detection,
				kinds: declared.map(kind => ({
					kind: kind.kind,
					version: kind.version,
					on: on.has(kind.kind),
					allowed: !key.kinds.length || key.kinds.includes(kind.kind),
					expiresAfterMs: on.get(kind.kind) ?? null
				}))
			}
		};
	}

	/**
	 * Takes the app's manifest.
	 *
	 * @param call The call.
	 * @returns The reply.
	 */
	public async manifest(
		call: PluginCallRequest & { readonly manifest?: unknown }
	): Promise<PluginReply<ManifestOutcome>> {
		const admitted = await this.admit(call);

		if (admitted.status !== "ok") return admitted;

		const { guildId, app, rate } = admitted;
		const parsed = pluginManifestSchema(app.id).safeParse(call.manifest);

		if (!parsed.success)
			return {
				status: "ok",
				rate,
				body: {
					declared: false,
					problems: parsed.error.issues
						.slice(0, MAX_PROBLEMS)
						.map(issue =>
							`${issue.path.join(".") || "manifest"}: ${issue.message}`.slice(
								0,
								300
							)
						)
				}
			};

		const outcome = await this._dependencies.store.declare(
			guildId,
			app.id,
			parsed.data,
			this._dependencies.graceMs()
		);

		return {
			status: "ok",
			rate,
			body:
				outcome.status === "declared"
					? { declared: true }
					: { declared: false, kind: outcome.kind, why: outcome.why }
		};
	}
}
