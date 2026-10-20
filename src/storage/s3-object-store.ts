import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, ListObjectsV2Command } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { Readable } from "node:stream";
import type { ObjectStore } from "./object-store.js";

export interface S3ObjectStoreConfig {
  bucket: string;
  /** Configurable so one client serves both Cloudflare R2 and self-hosted MinIO — both speak the S3 API (§4 of the data-layer design). Omit for real AWS S3. */
  endpoint?: string;
  region?: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** MinIO (and most non-AWS S3-compatible stores) need path-style URLs (`endpoint/bucket/key`); AWS S3 defaults to virtual-hosted style and rejects this for some bucket names. */
  forcePathStyle?: boolean;
}

const DEFAULT_EXPIRES_SECONDS = 60 * 60;

/** One S3-compatible client for Cloudflare R2 (hosted) and MinIO (self-host opt-in) — see §4 of the data-layer design for why a single implementation covers both. */
export class S3ObjectStore implements ObjectStore {
  private readonly client: S3Client;
  private readonly bucket: string;

  constructor(config: S3ObjectStoreConfig) {
    this.bucket = config.bucket;
    this.client = new S3Client({
      region: config.region ?? "auto",
      endpoint: config.endpoint,
      forcePathStyle: config.forcePathStyle ?? Boolean(config.endpoint),
      credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
    });
  }

  async putObject(key: string, data: Buffer | Readable, contentType: string): Promise<void> {
    await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: data, ContentType: contentType }));
  }

  /** Presigned GET generated per call, never persisted — a stale key in stored data never becomes a dead link because no URL is ever stored (§4). */
  async getObjectUrl(key: string, opts?: { expiresInSeconds?: number }): Promise<string> {
    const command = new GetObjectCommand({ Bucket: this.bucket, Key: key });
    return getSignedUrl(this.client, command, { expiresIn: opts?.expiresInSeconds ?? DEFAULT_EXPIRES_SECONDS });
  }

  async getObjectStream(key: string): Promise<Readable> {
    const result = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    return result.Body as Readable;
  }

  async deleteObject(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  /** Paginated key listing under `prefix`. Used by campaign export (ADR §2 S17) — narrower than the shared ObjectStore interface, see ListableObjectStore. */
  async listObjects(prefix: string): Promise<string[]> {
    const keys: string[] = [];
    let continuationToken: string | undefined;
    do {
      const result = await this.client.send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, ContinuationToken: continuationToken }));
      for (const obj of result.Contents ?? []) if (obj.Key) keys.push(obj.Key);
      continuationToken = result.IsTruncated ? result.NextContinuationToken : undefined;
    } while (continuationToken);
    return keys;
  }
}
