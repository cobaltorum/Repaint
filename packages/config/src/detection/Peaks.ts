/**
 * What can peak: a channel far busier than usual, a channel drawing many flags, a wave of joins,
 * scanning falling behind, and messages going unchecked.
 */
export type PeakKind = "channel_spike" | "flag_surge" | "join_wave" | "gate" | "degraded";

/**
 * Something peaking now.
 */
export interface Peak {
	/** What's peaking. */
	readonly kind: PeakKind;

	/** The channel it's in, if any. */
	readonly channelId: string | null;

	/** When it started, in milliseconds since 1970. */
	readonly startedAt: number;

	/** The highest it reached. */
	readonly highest: number;

	/** When it was last seen, in milliseconds since 1970. */
	readonly seenAt: number;
}

/**
 * One sighting of something peaking.
 */
export interface PeakSighting {
	/** What's peaking. */
	readonly kind: PeakKind;

	/** The channel it's in, if any. */
	readonly channelId?: string | null;

	/** How high it is. */
	readonly value: number;
}

/**
 * How long a peak goes unseen before it's over, in milliseconds.
 */
export const PEAK_CALM_MS = 2 * 60_000;

/**
 * The most peaks one server can have at once.
 */
const MAX_PEAKS = 100;

/**
 * The most servers with peaks remembered.
 */
const MAX_PEAK_SERVERS = 10_000;

/**
 * Each server's active peaks, in memory. A peak starts when first seen, and is over once nothing
 * was seen of it for a while.
 */
export class PeakBoard {
	/**
	 * Each server's peaks, by kind and channel.
	 */
	private readonly _servers = new Map<string, Map<string, Peak>>();

	/**
	 * Notes a sighting.
	 *
	 * @param guildId The server.
	 * @param sighting What was seen.
	 * @param now The time, in milliseconds.
	 * @returns The peak, when this sighting starts one, or null.
	 */
	public sight(guildId: string, sighting: PeakSighting, now: number): Peak | null {
		const peaks = this._servers.get(guildId) ?? new Map<string, Peak>();
		const channelId = sighting.channelId ?? null;
		const key = `${sighting.kind}:${channelId ?? ""}`;
		const known = peaks.get(key);
		const isStarting = !known || now - known.seenAt >= PEAK_CALM_MS;
		const peak: Peak = {
			kind: sighting.kind,
			channelId,
			startedAt: known && !isStarting ? known.startedAt : now,
			highest:
				known && !isStarting ? Math.max(known.highest, sighting.value) : sighting.value,
			seenAt: now
		};

		if (!known && peaks.size >= MAX_PEAKS) return null;

		peaks.set(key, peak);
		this._servers.delete(guildId);
		this._servers.set(guildId, peaks);

		const oldest = this._servers.keys().next();

		if (this._servers.size > MAX_PEAK_SERVERS && !oldest.done)
			this._servers.delete(oldest.value);

		return isStarting ? peak : null;
	}

	/**
	 * Ends the peaks nothing was seen of for a while.
	 *
	 * @param now The time, in milliseconds.
	 * @returns The peaks that ended, with their servers.
	 */
	public settle(now: number): { readonly guildId: string; readonly peak: Peak }[] {
		const ended: { guildId: string; peak: Peak }[] = [];

		for (const [guildId, peaks] of this._servers) {
			for (const [key, peak] of peaks)
				if (now - peak.seenAt >= PEAK_CALM_MS) {
					peaks.delete(key);
					ended.push({ guildId, peak });
				}

			if (!peaks.size) this._servers.delete(guildId);
		}

		return ended;
	}

	/**
	 * Lists a server's active peaks.
	 *
	 * @param guildId The server.
	 * @param now The time, in milliseconds.
	 * @returns The peaks, the oldest first.
	 */
	public active(guildId: string, now: number): Peak[] {
		return [...(this._servers.get(guildId)?.values() ?? [])]
			.filter(peak => now - peak.seenAt < PEAK_CALM_MS)
			.sort((first, second) => first.startedAt - second.startedAt);
	}
}

/**
 * Says what a peak is, in a sentence.
 *
 * @param peak The peak.
 * @param channel The channel's name as the reader may see it, or null.
 * @returns The words.
 */
export function describePeak(peak: Pick<Peak, "kind" | "highest">, channel: string | null): string {
	const where = channel ?? "A channel";

	switch (peak.kind) {
		case "channel_spike":
			return `${where} is far busier than usual, up to ${peak.highest} messages a minute.`;
		case "flag_surge":
			return `${where} is drawing many flags, up to ${peak.highest}.`;
		case "join_wave":
			return `Many members are joining, up to ${peak.highest} at once.`;
		case "gate":
			return "Scanning is behind, so OpenAI checks text before Jev reads it.";
		case "degraded":
			return "Messages are going unchecked.";
	}
}
