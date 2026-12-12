import { Peak, describePeak } from "@repaint/config";
import { ResponseRenderResult } from "@repaint/responses";
import { AlertWebhook } from "@lib/detection/Alerts.js";
import { AlertBody, AlertWebhooks } from "@lib/detection/AlertPublisher.js";

/**
 * The most posted peaks remembered.
 */
const MAX_REMEMBERED = 10_000;

/**
 * Which message a peak posts.
 */
export type PeakResponse = "detection.peak_started" | "detection.peak_ended";

/**
 * A server's settings for posting peaks.
 */
export interface PeakSettings {
	/** Whether AI Auto Moderation is on. */
	readonly isEnabled: boolean;

	/** The channel's webhook, or null to post none. */
	readonly webhook: AlertWebhook | null;

	/** The roles a new peak mentions. */
	readonly mentionRoles: readonly string[];

	/** How soon the same peak isn't posted again, in milliseconds. */
	readonly repeatAfterMs: number;
}

/**
 * What posting peaks works with.
 */
export interface PeakPostDependencies {
	/**
	 * Reads a server's settings for posting peaks.
	 *
	 * @param guildId The server.
	 * @returns The settings.
	 */
	settings(guildId: string): Promise<PeakSettings>;

	/**
	 * Renders a server's peak message.
	 *
	 * @param guildId The server.
	 * @param key Which message.
	 * @param variables What it says.
	 * @returns The message.
	 */
	render(
		guildId: string,
		key: PeakResponse,
		variables: {
			readonly detection_peak: string;
			readonly detection_peak_started_timestamp: number;
			readonly detection_peak_minutes: number;
			readonly detection_mentions: string | null;
		}
	): Promise<ResponseRenderResult>;

	/** Posting and editing through a webhook. */
	readonly webhooks: Pick<AlertWebhooks, "post" | "edit">;

	/**
	 * Hears of a failed post.
	 *
	 * @param error What went wrong.
	 * @param guildId The server.
	 */
	onError(error: unknown, guildId: string): void;
}

/**
 * A peak that was posted.
 */
interface Posted {
	/** When it was posted for. */
	readonly startedAt: number;

	/** Where. */
	readonly webhook: AlertWebhook;

	/** The message, once it's posted, or null where it wasn't. */
	readonly message: Promise<string | null>;
}

/**
 * Posts a server's active peaks where it asks, and marks each over when it ends. A peak seen
 * again soon after it was posted isn't posted again. The messages hold nothing anyone wrote.
 */
export class PeakPosts {
	/**
	 * Each posted peak, by server, kind, and channel, the oldest first.
	 */
	private readonly _posted = new Map<string, Posted>();

	/**
	 * What posting peaks works with.
	 */
	private readonly _dependencies: PeakPostDependencies;

	/**
	 * @param dependencies What posting peaks works with.
	 */
	public constructor(dependencies: PeakPostDependencies) {
		this._dependencies = dependencies;
	}

	/**
	 * Posts a peak that started.
	 *
	 * @param guildId The server.
	 * @param peak The peak.
	 * @returns A promise that resolves once it's posted or passed over.
	 */
	public async started(guildId: string, peak: Peak): Promise<void> {
		const settings = await this._dependencies.settings(guildId);
		const { webhook } = settings;

		if (!settings.isEnabled || !webhook) return;

		const key = peakKey(guildId, peak);
		const last = this._posted.get(key);

		if (last && peak.startedAt - last.startedAt < settings.repeatAfterMs) return;

		const mentions = settings.mentionRoles.map(id => `<@&${id}>`).join(" ") || null;
		const message = this._send(guildId, async () => {
			const body = await this._body(guildId, "detection.peak_started", peak, mentions);

			if (!body) return null;

			const posted = await this._dependencies.webhooks.post(webhook, {
				...body,
				allowed_mentions: { parse: [], roles: [...settings.mentionRoles] }
			});

			return posted.messageId;
		});

		this._posted.delete(key);
		this._posted.set(key, { startedAt: peak.startedAt, webhook, message });

		const oldest = this._posted.keys().next();

		if (this._posted.size > MAX_REMEMBERED && !oldest.done) this._posted.delete(oldest.value);

		await message;
	}

	/**
	 * Marks a peak's message over. An earlier peak's message stays as that one's end left it.
	 *
	 * @param guildId The server.
	 * @param peak The peak.
	 * @returns A promise that resolves once it's edited or passed over.
	 */
	public async ended(guildId: string, peak: Peak): Promise<void> {
		const posted = this._posted.get(peakKey(guildId, peak));

		if (!posted || posted.startedAt !== peak.startedAt) return;

		const messageId = await posted.message;

		if (!messageId) return;

		await this._send(guildId, async () => {
			const body = await this._body(guildId, "detection.peak_ended", peak, null);

			if (body)
				await this._dependencies.webhooks.edit(posted.webhook, messageId, {
					...body,
					allowed_mentions: { parse: [] }
				});

			return null;
		});
	}

	/**
	 * Renders a peak's message.
	 *
	 * @param guildId The server.
	 * @param key Which message.
	 * @param peak The peak.
	 * @param mentions Who it mentions, if anyone.
	 * @returns The message, or null when the server turned it off.
	 * @throws When it can't be rendered.
	 */
	private async _body(
		guildId: string,
		key: PeakResponse,
		peak: Peak,
		mentions: string | null
	): Promise<AlertBody | null> {
		const rendered = await this._dependencies.render(guildId, key, {
			detection_peak: describePeak(peak, peak.channelId ? `<#${peak.channelId}>` : null),
			detection_peak_started_timestamp: Math.floor(peak.startedAt / 1_000),
			detection_peak_minutes: Math.max(
				1,
				Math.round((peak.seenAt - peak.startedAt) / 60_000)
			),
			detection_mentions: mentions
		});

		if (rendered.status === "skipped") return null;
		if (rendered.status !== "ready")
			throw new Error(`The ${key} response couldn't be rendered.`);

		return rendered.body;
	}

	/**
	 * Runs a post or an edit, reporting a failure instead of throwing it.
	 *
	 * @param guildId The server.
	 * @param send The post or edit.
	 * @returns The message's ID, or null.
	 */
	private _send(guildId: string, send: () => Promise<string | null>): Promise<string | null> {
		return send().catch((error: unknown) => {
			this._dependencies.onError(error, guildId);

			return null;
		});
	}
}

/**
 * Names a peak for remembering it.
 *
 * @param guildId The server.
 * @param peak The peak.
 * @returns The key.
 */
function peakKey(guildId: string, peak: Peak): string {
	return `${guildId}:${peak.kind}:${peak.channelId ?? ""}`;
}
