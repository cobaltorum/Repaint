import { createServerFn } from "@tanstack/react-start";
import { TranscriptIdSchema } from "@repaint/transcripts";

import { readTranscript, readTranscriptMedia } from "@/server/Transcripts";

/**
 * Reads a transcript's ciphertext. The key stays in the browser, in the link's fragment.
 */
export const getTranscript = createServerFn({ method: "GET" })
	.validator(TranscriptIdSchema)
	.handler(({ data: id }) => readTranscript(id));

/**
 * Creates short-lived links to a transcript's saved media.
 */
export const getTranscriptMedia = createServerFn({ method: "GET" })
	.validator(TranscriptIdSchema)
	.handler(({ data: id }) => readTranscriptMedia(id));
