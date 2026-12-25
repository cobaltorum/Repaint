import { DetectionSubjectType, SignalSource } from "@repaint/database";
import { parseDuration } from "@repaint/utils/duration";
import { z } from "zod";

import {
	AccountSurfacesSchema,
	CoveredMediaSchema,
	FILTER_BYPASS_KIND,
	IMAGE_BACKUP_KINDS,
	ImageScreenSchema,
	PickReasonsSchema,
	SignalTextContentSchema,
	WithheldReasonSchema
} from "./ContentKinds.js";
import {
	createSignalKindRegistry,
	type SignalKindDefinition,
	type SignalKindRegistry
} from "./Kinds.js";
import {
	CUSTOM_SIGNAL_KIND_PREFIX,
	MAX_EVIDENCE_SCORE,
	type CustomSignal,
	type DetectionConfig
} from "./Settings.js";
import { MESSAGE_REPORT_KIND } from "./ReportKinds.js";
import { pluginSignalKinds } from "./Plugins.js";
import { riskCheckOf } from "./RiskKinds.js";

/**
 * How long a custom signal counts when its saved lifetime can't be read, in milliseconds. The
 * settings schema only accepts lifetimes that parse, so this is only a guard.
 */
const DEFAULT_CUSTOM_SIGNAL_LIFETIME_MS = 86_400_000;

/**
 * A score on Jev's evidence scale.
 */
const EvidenceScoreSchema = z.number().min(0).max(MAX_EVIDENCE_SCORE);

/**
 * What a custom signal's evidence holds. It's shown without the age gate, so it never holds member
 * content.
 */
const CustomSignalEvidenceSchema = z.object({
	/** The custom signal. */
	signal_id: z.string().max(32),

	/** What Jev scored the content. */
	score: EvidenceScoreSchema,

	/** The cutoff the score reached, as it was then. */
	cutoff: EvidenceScoreSchema,

	/** Why the content isn't kept, when it isn't. */
	withheld: WithheldReasonSchema.optional(),

	/** The screen of the message's images, when it has any. */
	images: ImageScreenSchema.optional(),

	/** The files that screen covered, when it cleared them. */
	media: CoveredMediaSchema.optional(),

	/** What made sampling likelier to pick the message. */
	read_for: PickReasonsSchema.optional(),

	/** Whether it answers a question a flow asked Jev. */
	asked: z.boolean().optional(),

	/** The parts of a member's profile it was read from, for a finding about a profile. */
	account_surfaces: AccountSurfacesSchema.optional()
});

/**
 * Names the kind a custom signal's results have.
 *
 * @param id The custom signal's ID.
 * @returns The kind.
 */
export function customSignalKindName(id: string): string {
	return `${CUSTOM_SIGNAL_KIND_PREFIX}${id}`;
}

/**
 * Describes a custom signal as a signal kind. The signal's own weight, minimum confidence, and
 * lifetime are the kind's.
 *
 * @param signal The server's custom signal.
 * @returns The kind.
 */
export function customSignalKind(signal: CustomSignal): SignalKindDefinition {
	return {
		kind: customSignalKindName(signal.id),
		source: SignalSource.Content,
		label: signal.name,
		subjects: [DetectionSubjectType.Message, DetectionSubjectType.Member],
		enabled: signal.enabled,
		weight: signal.weight,
		minConfidence: signal.min_confidence,
		expiresAfterMs: parseDuration(signal.expires_after) ?? DEFAULT_CUSTOM_SIGNAL_LIFETIME_MS,
		evidence: CustomSignalEvidenceSchema,
		content: SignalTextContentSchema
	};
}

/**
 * Gets the custom signals within the tier's limit. Those past it are paused.
 *
 * @param config The server's detection settings.
 * @param customSignalLimit The tier's custom signal limit.
 * @returns The signals within the limit.
 */
function withinLimit(
	config: Pick<DetectionConfig, "content_analysis">,
	customSignalLimit: number
): readonly CustomSignal[] {
	return config.content_analysis.custom_signals.slice(0, customSignalLimit);
}

/**
 * Gets the custom signals content is checked for: those within the tier's limit that are turned
 * on, and not kept for flows' questions alone. Anything else would spend the scan budget on a
 * result that can't count.
 *
 * @param config The server's detection settings.
 * @param customSignalLimit The tier's custom signal limit.
 * @returns The signals to ask about.
 */
export function activeCustomSignals(
	config: Pick<DetectionConfig, "content_analysis">,
	customSignalLimit: number
): readonly CustomSignal[] {
	return withinLimit(config, customSignalLimit).filter(
		signal => signal.enabled && !signal.only_when_asked && signal.reads !== "accounts"
	);
}

/**
 * Gets the custom signals members' profiles are checked for: those within the tier's limit that
 * are turned on and read accounts.
 *
 * @param config The server's detection settings.
 * @param customSignalLimit The tier's custom signal limit.
 * @returns The signals to ask about.
 */
export function accountSignals(
	config: Pick<DetectionConfig, "content_analysis">,
	customSignalLimit: number
): readonly CustomSignal[] {
	return withinLimit(config, customSignalLimit).filter(
		signal => signal.enabled && !signal.only_when_asked && signal.reads !== "messages"
	);
}

/**
 * Finds a custom signal a flow may ask Jev about: one within the tier's limit that's turned on.
 *
 * @param config The server's detection settings.
 * @param id The signal.
 * @param customSignalLimit The tier's custom signal limit.
 * @returns The signal, or undefined.
 */
export function askableSignal(
	config: Pick<DetectionConfig, "content_analysis">,
	id: string,
	customSignalLimit: number
): CustomSignal | undefined {
	// A question is about messages, so a signal that reads only accounts can't be asked.
	return withinLimit(config, customSignalLimit).find(
		signal => signal.id === id && signal.enabled && signal.reads !== "accounts"
	);
}

/**
 * Builds the kinds one server accepts: Repaint's built-in kinds, and the server's own custom signals.
 * A custom kind is only ever looked up in that server's settings, never among the built-in kinds,
 * so no server accepts another's.
 *
 * @param builtIn Repaint's own kinds.
 * @param config The server's detection settings.
 * @param customSignalLimit The tier's custom signal limit. Signals past it are paused.
 * @param pluginAppLimit The tier's plugin app limit. Apps past it are paused.
 * @returns The server's kinds.
 */
export function serverSignalKinds(
	builtIn: SignalKindRegistry,
	config: Pick<DetectionConfig, "content_analysis"> &
		Partial<Pick<DetectionConfig, "report_signals" | "risk_analysis" | "plugins">>,
	customSignalLimit: number,
	pluginAppLimit: number
): SignalKindRegistry {
	const custom = createSignalKindRegistry(
		withinLimit(config, customSignalLimit).map(customSignalKind)
	);
	const plugins = pluginSignalKinds(config, pluginAppLimit);

	return {
		get: kind => {
			if (kind.startsWith(CUSTOM_SIGNAL_KIND_PREFIX)) return custom.get(kind);

			const plugin = plugins.get(kind);

			if (plugin) return plugin;

			const definition = builtIn.get(kind);

			// Filter bypass, the backup image check, report signals, and each risk check have their
			// own switches in the server's settings.
			const check = riskCheckOf(kind);

			if (definition && check)
				return {
					...definition,
					enabled: config.risk_analysis?.[check].enabled === true
				};

			if (definition && kind === FILTER_BYPASS_KIND.kind)
				return {
					...definition,
					enabled: config.content_analysis.filter_bypass.enabled
				};

			if (definition && IMAGE_BACKUP_KINDS.some(backup => backup.kind === kind))
				return { ...definition, enabled: config.content_analysis.image_backup };

			if (definition && kind === MESSAGE_REPORT_KIND.kind)
				return { ...definition, enabled: config.report_signals === true };

			return definition;
		}
	};
}
