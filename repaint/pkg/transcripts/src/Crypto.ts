import { createCipheriv, randomBytes } from "node:crypto";
import { gzip } from "node:zlib";
import { promisify } from "node:util";

import {
	MAX_ENCRYPTED_TRANSCRIPT_BYTES,
	MAX_TRANSCRIPT_BYTES,
	TranscriptDocumentSchema,
	type TranscriptDocument
} from "./index.js";

const compress = promisify(gzip);

/**
 * Compresses and encrypts a validated transcript with a fresh AES-256-GCM key and nonce.
 *
 * @param document - The snapshot to validate, serialize, and authenticate using its transcript ID.
 * @returns A payload buffer containing nonce, ciphertext, and tag, plus a base64url fragment key.
 * @throws RangeError - If the plaintext or encrypted payload exceeds its size limit.
 * @throws Error - If snapshot validation, compression, or encryption fails.
 * @remarks Store only the payload; the key belongs in the share URL, not the transcript table.
 */
export async function encryptTranscript(document: TranscriptDocument): Promise<{
	payload: Buffer;
	key: string;
}> {
	const validated = TranscriptDocumentSchema.parse(document);

	const plaintext = Buffer.from(JSON.stringify(validated));
	if (plaintext.byteLength > MAX_TRANSCRIPT_BYTES) {
		throw new RangeError("The transcript exceeds the uncompressed size limit.");
	}

	const key = randomBytes(32);
	const nonce = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", key, nonce);
	cipher.setAAD(Buffer.from(validated.id));

	const compressed = await compress(plaintext);
	const payload = Buffer.concat([
		nonce,
		cipher.update(compressed),
		cipher.final(),
		cipher.getAuthTag()
	]);

	if (payload.byteLength > MAX_ENCRYPTED_TRANSCRIPT_BYTES) {
		throw new RangeError("The transcript exceeds the encrypted size limit.");
	}

	return { payload, key: key.toString("base64url") };
}
