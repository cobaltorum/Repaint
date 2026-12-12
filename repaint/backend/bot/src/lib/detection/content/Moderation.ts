import OpenAI, {
	APIConnectionError,
	APIConnectionTimeoutError,
	APIError,
	ClientOptions,
	RateLimitError
} from "openai";
import { ModerationCreateParams } from "openai/resources/moderations";
import { z } from "zod";
import {
	describeStatus,
	isAccountStatus,
	ModelFailure,
	ModerationOutcome
} from "@lib/detection/Types.js";

/**
 * OpenAI's moderation model, which is free to use.
 */
const MODERATION_MODEL = "omni-moderation-latest";

/**
 * The timeout for one moderation request, in milliseconds.
 */
const MODERATION_TIMEOUT_MS = 5_000;

/**
 * The parts of a moderation result Repaint reads. All three are needed to screen content.
 */
const ResultSchema = z.object({
	categories: z.record(z.string(), z.boolean().nullable()),
	category_scores: z.record(z.string(), z.number().min(0).max(1)),
	category_applied_input_types: z.record(z.string(), z.array(z.string()))
});

/**
 * How to reach OpenAI.
 */
export interface ModerationClientOptions {
	/** OpenAI's API key. Without one there's no client. */
	readonly apiKey: string | undefined;

	/** The fetch to send requests with. Tests pass a fake. */
	readonly fetch?: ClientOptions["fetch"];
}

/**
 * Asks OpenAI's moderation model about one text or one image at a time.
 */
export class ModerationClient {
	/**
	 * OpenAI's client.
	 */
	private readonly _client: OpenAI;

	/**
	 * @param client OpenAI's client.
	 */
	private constructor(client: OpenAI) {
		this._client = client;
	}

	/**
	 * Creates a client.
	 *
	 * @param options How to reach OpenAI.
	 * @returns The client, or null when no API key is set.
	 */
	public static create(options: ModerationClientOptions): ModerationClient | null {
		if (!options.apiKey) return null;

		return new ModerationClient(
			new OpenAI({ apiKey: options.apiKey, fetch: options.fetch, logLevel: "off" })
		);
	}

	/**
	 * Moderates text. All of it is sent, so a screen covers everything that could be kept.
	 *
	 * @param text The text.
	 * @returns What OpenAI said about it.
	 */
	public moderateText(text: string): Promise<ModerationOutcome> {
		return this._moderate([{ type: "text", text }]);
	}

	/**
	 * Moderates one image.
	 *
	 * @param jpeg The image as JPEG bytes.
	 * @returns What OpenAI said about it.
	 */
	public moderateImage(jpeg: Uint8Array): Promise<ModerationOutcome> {
		const url = `data:image/jpeg;base64,${Buffer.from(jpeg).toString("base64")}`;

		return this._moderate([{ type: "image_url", image_url: { url } }]);
	}

	/**
	 * Sends one moderation request.
	 *
	 * @param input The text or image.
	 * @returns What OpenAI said, or why it couldn't.
	 */
	private async _moderate(input: ModerationCreateParams["input"]): Promise<ModerationOutcome> {
		let response;

		try {
			response = await this._client.moderations.create(
				{ model: MODERATION_MODEL, input },
				{ timeout: MODERATION_TIMEOUT_MS, maxRetries: 0 }
			);
		} catch (error) {
			return { ok: false, failure: toFailure(error) };
		}

		const result = ResultSchema.safeParse(response.results?.[0]);

		if (!result.success)
			return {
				ok: false,
				failure: { kind: "invalid", message: "OpenAI's reply couldn't be read." }
			};

		return {
			ok: true,
			categories: Object.fromEntries(
				Object.entries(result.data.categories).map(([name, flagged]) => [
					name,
					flagged === true
				])
			),
			scores: result.data.category_scores,
			appliedInputTypes: result.data.category_applied_input_types
		};
	}
}

/**
 * Classifies a failed request. The SDK's own messages can quote the response, which could repeat
 * moderated content, so none of them is kept.
 *
 * @param error What the SDK threw.
 * @returns The failure.
 */
function toFailure(error: unknown): ModelFailure {
	if (error instanceof APIConnectionTimeoutError)
		return { kind: "timeout", message: "The request timed out." };
	if (error instanceof APIConnectionError)
		return { kind: "unavailable", message: "The service couldn't be reached." };

	if (error instanceof RateLimitError) {
		const seconds = Number(error.headers?.get("retry-after"));

		return {
			kind: "rate_limited",
			retryAfterMs: seconds > 0 ? seconds * 1_000 : null,
			message: describeStatus(error.status)
		};
	}

	if (error instanceof APIError) {
		const status: number | undefined = error.status;
		const message = describeStatus(status);

		if (status !== undefined && isAccountStatus(status)) return { kind: "account", message };

		return {
			kind: status !== undefined && status >= 500 ? "unavailable" : "rejected",
			message
		};
	}

	return {
		kind: "rejected",
		message: error instanceof Error ? error.name : "The request failed."
	};
}
