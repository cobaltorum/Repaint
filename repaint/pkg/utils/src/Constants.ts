/** The content to use for messages with no content. */
export const EmptyMessageContent = "Unknown message content.";

/** A regex to match permanent expiration strings. */
export const PermanentExpirationRegex = /^(?:permanent|perm|p|infinity|inf|forever|never)$/i;

/** The shortest timeout accepted by Discord. */
export const MinimumMuteDuration = 60_000;

/** The longest timeout accepted by Discord. */
export const MaximumMuteDuration = 28 * 24 * 60 * 60 * 1_000;

/** The message shown when an unexpected operation failure reaches a user. */
export const UnexpectedErrorMessage = "Something went wrong while processing that request.";
