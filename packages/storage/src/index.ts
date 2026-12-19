import {
	CopyObjectCommand,
	DeleteObjectsCommand,
	GetBucketLifecycleConfigurationCommand,
	GetObjectCommand,
	HeadObjectCommand,
	type LifecycleRule,
	PutBucketLifecycleConfigurationCommand,
	S3Client,
	S3ServiceException
} from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { Readable } from "node:stream";

/**
 * The most keys one DeleteObjects request may name.
 */
const DELETE_BATCH_SIZE = 1_000;

/**
 * The lifecycle rule that removes buffered media nobody saved.
 */
const BUFFER_RULE_ID = "repaint-buffer-expiry";

/**
 * The prefix of media buffered when its message arrived.
 */
const BUFFER_PREFIX = "buffer/";

/**
 * The prefix of media a transcript saved.
 */
const MEDIA_PREFIX = "media/";

/**
 * Matches the attachment ID in a Discord CDN attachment URL.
 */
const ATTACHMENT_URL_PATTERN =
	/^https:\/\/(?:cdn|media)\.discordapp\.(?:com|net)\/(?:ephemeral-)?attachments\/\d{17,20}\/(\d{17,20})\//;

/**
 * The credentials and bucket R2 is reached with.
 */
export interface R2Options {
	/**
	 * The Cloudflare account ID, which names the R2 endpoint.
	 */
	readonly accountId: string;

	/**
	 * The R2 API token's access key ID.
	 */
	readonly accessKeyId: string;

	/**
	 * The R2 API token's secret.
	 */
	readonly secretAccessKey: string;

	/**
	 * The bucket transcript media is stored in.
	 */
	readonly bucket: string;
}

/**
 * An object's size and media type.
 */
export interface StoredObject {
	/**
	 * The object's size in bytes.
	 */
	readonly size: number;

	/**
	 * The object's media type, when one was stored.
	 */
	readonly contentType: string | null;

	/**
	 * The attachment's size before the media service cut it down to fit, or null when it wasn't.
	 */
	readonly originalSize: number | null;

	/**
	 * How many seconds of a trimmed video or audio file were kept.
	 */
	readonly keptSeconds: number | null;

	/**
	 * How long the trimmed file was, in seconds, when known.
	 */
	readonly durationSeconds: number | null;
}

/**
 * Reads a non-negative number from object metadata.
 *
 * @param value The metadata value.
 * @returns The number, or null when it's missing or not a number.
 */
function metadataNumber(value: string | undefined): number | null {
	const number = Number(value);

	return value && Number.isFinite(number) && number >= 0 ? number : null;
}

/**
 * Stores transcript media in a Cloudflare R2 bucket through its S3-compatible API.
 */
export class R2Storage {
	/**
	 * The bucket's name.
	 */
	public readonly bucket: string;

	/**
	 * The S3 client pointed at R2.
	 */
	private readonly _client: S3Client;

	/**
	 * Creates a client for one bucket.
	 *
	 * @param options The account, credentials, and bucket.
	 */
	public constructor(options: R2Options) {
		this.bucket = options.bucket;
		this._client = new S3Client({
			region: "auto",
			endpoint: `https://${options.accountId}.r2.cloudflarestorage.com`,
			credentials: {
				accessKeyId: options.accessKeyId,
				secretAccessKey: options.secretAccessKey
			}
		});
	}

	/**
	 * Streams an object into the bucket, in parts when it's large.
	 *
	 * @param key The object's key.
	 * @param body The object's contents.
	 * @param contentType The object's media type, when known.
	 * @param signal Aborts the upload.
	 * @returns A promise that resolves once the object is stored.
	 */
	public async upload(
		key: string,
		body: Readable | Uint8Array,
		contentType: string | null,
		signal?: AbortSignal
	): Promise<void> {
		const upload = new Upload({
			client: this._client,
			params: {
				Bucket: this.bucket,
				Key: key,
				Body: body,
				...(contentType ? { ContentType: contentType } : {})
			},
			queueSize: 2,
			partSize: 8 * 1_024 * 1_024
		});

		signal?.addEventListener("abort", () => void upload.abort(), { once: true });

		await upload.done();
	}

	/**
	 * Gets an object's size and media type.
	 *
	 * @param key The object's key.
	 * @returns The object's details, or null when it doesn't exist.
	 */
	public async head(key: string): Promise<StoredObject | null> {
		try {
			const result = await this._client.send(
				new HeadObjectCommand({ Bucket: this.bucket, Key: key })
			);

			const metadata = result.Metadata ?? {};

			return {
				size: result.ContentLength ?? 0,
				contentType: result.ContentType ?? null,
				originalSize: metadataNumber(metadata["original-size"]),
				keptSeconds: metadataNumber(metadata["kept-seconds"]),
				durationSeconds: metadataNumber(metadata["duration-seconds"])
			};
		} catch (error) {
			if (isNotFound(error)) return null;
			throw error;
		}
	}

	/**
	 * Copies an object within the bucket, without downloading it.
	 *
	 * @param from The source object's key.
	 * @param to The new object's key.
	 * @returns A promise that resolves once the copy exists.
	 */
	public async copy(from: string, to: string): Promise<void> {
		await this._client.send(
			new CopyObjectCommand({
				Bucket: this.bucket,
				Key: to,
				CopySource: `${this.bucket}/${encodeURIComponent(from).replaceAll("%2F", "/")}`
			})
		);
	}

	/**
	 * Deletes objects in batches of up to 1,000 keys.
	 *
	 * @param keys The objects' keys.
	 * @returns A promise that resolves once every batch is deleted.
	 */
	public async deleteMany(keys: readonly string[]): Promise<void> {
		for (let index = 0; index < keys.length; index += DELETE_BATCH_SIZE) {
			const batch = keys.slice(index, index + DELETE_BATCH_SIZE);

			await this._client.send(
				new DeleteObjectsCommand({
					Bucket: this.bucket,
					Delete: { Objects: batch.map(key => ({ Key: key })), Quiet: true }
				})
			);
		}
	}

	/**
	 * Creates a short-lived link that downloads an object.
	 *
	 * @param key The object's key.
	 * @param expiresInSeconds How long the link works.
	 * @returns The signed URL.
	 */
	public signedUrl(key: string, expiresInSeconds: number): Promise<string> {
		return getSignedUrl(
			this._client,
			new GetObjectCommand({ Bucket: this.bucket, Key: key }),
			{ expiresIn: expiresInSeconds }
		);
	}

	/**
	 * Makes the bucket delete buffered media a day after it was uploaded, keeping any other
	 * lifecycle rules the bucket has.
	 *
	 * @returns A promise that resolves once the rule is in place.
	 */
	public async expireBufferedMedia(): Promise<void> {
		let rules: LifecycleRule[] = [];

		try {
			const current = await this._client.send(
				new GetBucketLifecycleConfigurationCommand({ Bucket: this.bucket })
			);

			rules = current.Rules ?? [];
		} catch (error) {
			if (!isNotFound(error)) throw error;
		}

		const rule: LifecycleRule = {
			ID: BUFFER_RULE_ID,
			Status: "Enabled",
			Filter: { Prefix: BUFFER_PREFIX },
			Expiration: { Days: 1 }
		};

		await this._client.send(
			new PutBucketLifecycleConfigurationCommand({
				Bucket: this.bucket,
				LifecycleConfiguration: {
					Rules: [...rules.filter(existing => existing.ID !== BUFFER_RULE_ID), rule]
				}
			})
		);
	}
}

/**
 * Gets the key media is buffered under when its message arrives.
 *
 * @param guildId The guild the message was sent in.
 * @param attachmentId The attachment's ID.
 * @returns The object's key.
 */
export function bufferKey(guildId: string, attachmentId: string): string {
	return `${BUFFER_PREFIX}${guildId}/${attachmentId}`;
}

/**
 * Gets the key media is kept under once a transcript saves it.
 *
 * @param guildId The guild the message was sent in.
 * @param attachmentId The attachment's ID.
 * @returns The object's key.
 */
export function mediaKey(guildId: string, attachmentId: string): string {
	return `${MEDIA_PREFIX}${guildId}/${attachmentId}`;
}

/**
 * Gets the ID a saved attachment is recorded under.
 *
 * @param guildId The guild the message was sent in.
 * @param attachmentId The attachment's ID.
 * @returns The media ID.
 */
export function mediaId(guildId: string, attachmentId: string): string {
	return `${guildId}:${attachmentId}`;
}

/**
 * Reads the attachment ID from a Discord CDN attachment URL.
 *
 * @param url The attachment URL.
 * @returns The attachment's ID, or null when the URL isn't a Discord attachment.
 */
export function attachmentIdFromUrl(url: string): string | null {
	return ATTACHMENT_URL_PATTERN.exec(url)?.[1] ?? null;
}

/**
 * Creates R2 storage from environment variables.
 *
 * @param env The environment, with `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`
 * and `R2_BUCKET`.
 * @returns The storage, or null when any variable is missing.
 */
export function r2FromEnv(env: {
	readonly R2_ACCOUNT_ID?: string | undefined;
	readonly R2_ACCESS_KEY_ID?: string | undefined;
	readonly R2_SECRET_ACCESS_KEY?: string | undefined;
	readonly R2_BUCKET?: string | undefined;
	// Lets a whole environment object through, which TypeScript otherwise rejects as a weak type.
	readonly [key: string]: unknown;
}): R2Storage | null {
	const accountId = env.R2_ACCOUNT_ID;
	const accessKeyId = env.R2_ACCESS_KEY_ID;
	const secretAccessKey = env.R2_SECRET_ACCESS_KEY;
	const bucket = env.R2_BUCKET;

	if (!accountId || !accessKeyId || !secretAccessKey || !bucket) return null;

	return new R2Storage({ accountId, accessKeyId, secretAccessKey, bucket });
}

/**
 * Checks whether an S3 error means the object or configuration doesn't exist.
 *
 * @param error The thrown value.
 * @returns Whether it's a not-found error.
 */
function isNotFound(error: unknown): boolean {
	return (
		error instanceof S3ServiceException &&
		(error.$metadata.httpStatusCode === 404 ||
			error.name === "NotFound" ||
			error.name === "NoSuchKey" ||
			error.name === "NoSuchLifecycleConfiguration")
	);
}
