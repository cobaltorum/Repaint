import {
	MAX_ENCRYPTED_TRANSCRIPT_BYTES,
	MAX_TRANSCRIPT_BYTES,
	type TranscriptDocument,
	TranscriptDocumentSchema
} from "@repaint/transcripts";

/**
 * Decrypts a bounded payload locally and authenticates its transcript ID.
 *
 * @param id - The transcript identifier authenticated alongside the encrypted content.
 * @param key - The 43-character base64url key from the URL fragment; never sent to the server.
 * @param payload - The server's base64-encoded nonce, ciphertext, and authentication tag.
 * @returns The validated, unexpired snapshot after authenticated decryption and bounded decompression.
 * @throws RangeError - If encoded, encrypted, or decompressed content exceeds a size limit.
 * @throws Error - If decoding, authentication, decompression, validation, or expiration checks fail.
 */
export async function decryptTranscript(
	id: string,
	key: string,
	payload: string
): Promise<TranscriptDocument> {
	if (!/^[A-Za-z0-9_-]{43}$/.test(key)) throw new Error("Invalid decryption key.");
	if (payload.length > Math.ceil(MAX_ENCRYPTED_TRANSCRIPT_BYTES / 3) * 4)
		throw new RangeError("Transcript too large.");

	const bytes = Uint8Array.from(atob(payload), character => character.charCodeAt(0));
	if (bytes.length < 28 || bytes.length > MAX_ENCRYPTED_TRANSCRIPT_BYTES)
		throw new Error("Invalid encrypted transcript.");
	const keyBytes = Uint8Array.from(
		atob(`${key.replaceAll("-", "+").replaceAll("_", "/")}=`),
		character => character.charCodeAt(0)
	);
	const imported = await crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, ["decrypt"]);
	const plaintext = await crypto.subtle.decrypt(
		{
			name: "AES-GCM",
			iv: bytes.slice(0, 12),
			additionalData: new TextEncoder().encode(id),
			tagLength: 128
		},
		imported,
		bytes.slice(12)
	);

	const reader = new Blob([plaintext])
		.stream()
		.pipeThrough(new DecompressionStream("gzip"))
		.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;

	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.length;
			if (size > MAX_TRANSCRIPT_BYTES)
				throw new RangeError("Transcript exceeds the decompression limit.");
			chunks.push(value);
		}
	} finally {
		await reader.cancel();
	}

	const combined = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		combined.set(chunk, offset);
		offset += chunk.length;
	}

	const document = TranscriptDocumentSchema.parse(
		JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(combined))
	);
	if (document.id !== id) throw new Error("The transcript identifier does not match.");
	if (document.expiresAt !== null && Date.parse(document.expiresAt) <= Date.now())
		throw new Error("This transcript has expired.");
	return document;
}
