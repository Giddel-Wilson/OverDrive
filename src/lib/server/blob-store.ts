import {
	S3Client,
	PutObjectCommand,
	GetObjectCommand,
	DeleteObjectCommand,
	DeleteObjectsCommand,
	ListObjectsV2Command,
	NotFound
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { env } from '$env/dynamic/private';
import { PRESIGN_EXPIRES_SECONDS } from '$lib/shared/limits';

/** SHA-256 hex digest, server-side. WebCrypto is available globally in the Node 20 runtime. */
export async function sha256Hex(data: Uint8Array): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', data as BufferSource);
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function requireEnv(name: string): string {
	const value = env[name];
	if (!value) throw new Error(`${name} is not set — required for blob storage`);
	return value;
}

export type StorageProvider = 'b2' | 'r2';

export interface StoredObject {
	key: string;
	size: number;
	lastModified?: Date;
}

interface StoreTarget {
	provider: StorageProvider;
	bucket: string;
}

const cachedClients = new Map<StorageProvider, S3Client>();

function providerFromEnv(value: string | undefined, variable: string, fallback: StorageProvider): StorageProvider {
	if (value === undefined || value === '') return fallback;
	if (value === 'b2' || value === 'r2') return value;
	throw new Error(`${variable} must be "b2" or "r2"`);
}

function s3Client(provider: StorageProvider): S3Client {
	const cached = cachedClients.get(provider);
	if (cached) return cached;

	const prefix = provider === 'b2' ? 'B2' : 'R2';
	const client = new S3Client({
		region: env[`${prefix}_REGION`] || (provider === 'r2' ? 'auto' : 'us-west-004'),
		endpoint: requireEnv(`${prefix}_ENDPOINT`),
		credentials: {
			accessKeyId: requireEnv(provider === 'b2' ? 'B2_KEY_ID' : 'R2_ACCESS_KEY_ID'),
			secretAccessKey: requireEnv(provider === 'b2' ? 'B2_APPLICATION_KEY' : 'R2_SECRET_ACCESS_KEY')
		},
		requestChecksumCalculation: 'WHEN_REQUIRED',
		responseChecksumValidation: 'WHEN_REQUIRED'
	});
	cachedClients.set(provider, client);
	return client;
}

function providerBucket(provider: StorageProvider, backup: boolean): string {
	if (provider === 'b2') {
		return backup ? env.B2_BACKUP_BUCKET_NAME || requireEnv('B2_BUCKET_NAME') : requireEnv('B2_BUCKET_NAME');
	}
	return backup ? env.R2_BACKUP_BUCKET_NAME || requireEnv('R2_BUCKET_NAME') : requireEnv('R2_BUCKET_NAME');
}

function configuredTargets(readName: string, mirrorName: string, backup: boolean): StoreTarget[] {
	const readProvider = providerFromEnv(env[readName], readName, 'b2');
	const mirrorProvider = providerFromEnv(env[mirrorName], mirrorName, readProvider);
	if (env[mirrorName] && mirrorProvider === readProvider) {
		throw new Error(`${mirrorName} must differ from ${readName}`);
	}
	const providers = env[mirrorName] ? [readProvider, mirrorProvider] : [readProvider];
	return providers.map((provider) => ({ provider, bucket: providerBucket(provider, backup) }));
}

function createStore(targets: StoreTarget[]) {
	const stores = targets.map(({ provider, bucket }) => ({ bucket, client: s3Client(provider) }));
	const primary = stores[0];
	if (!primary) throw new Error('At least one object storage provider must be configured');

	async function listFrom(store: (typeof stores)[number], prefix: string): Promise<StoredObject[]> {
		const out: StoredObject[] = [];
		let ContinuationToken: string | undefined;
		do {
			const res = await store.client.send(new ListObjectsV2Command({
				Bucket: store.bucket, Prefix: prefix, ContinuationToken
			}));
			for (const o of res.Contents ?? []) if (o.Key) out.push({ key: o.Key, size: o.Size ?? 0 });
			ContinuationToken = res.IsTruncated ? res.NextContinuationToken : undefined;
		} while (ContinuationToken);
		return out;
	}

	return {
		async set(key: string, data: ArrayBuffer): Promise<void> {
			await Promise.all(stores.map(({ client, bucket }) =>
				client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: new Uint8Array(data) }))
			));
		},

		async get(key: string, _opts?: { type: 'arrayBuffer' }): Promise<ArrayBuffer | null> {
			try {
				const res = await primary.client.send(new GetObjectCommand({ Bucket: primary.bucket, Key: key }));
				if (!res.Body) return null;
				const bytes = await res.Body.transformToByteArray();
				return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
			} catch (err) {
				if (err instanceof NotFound) return null;
				if (
					typeof err === 'object' &&
					err !== null &&
					'$metadata' in err &&
					(err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404
				) return null;
				throw err;
			}
		},

		async delete(key: string): Promise<void> {
			await Promise.all(stores.map(({ client, bucket }) =>
				client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }))
			));
		},

		async deleteMany(keys: string[]): Promise<{ failed: string[] }> {
			const results = await Promise.all(stores.map(async ({ client, bucket }) => {
				const failed: string[] = [];
				for (let i = 0; i < keys.length; i += 1000) {
					const batch = keys.slice(i, i + 1000);
					try {
						const res = await client.send(new DeleteObjectsCommand({
							Bucket: bucket, Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true }
						}));
						for (const e of res.Errors ?? []) if (e.Key) failed.push(e.Key);
					} catch {
						failed.push(...batch);
					}
				}
				return failed;
			}));
			return { failed: [...new Set(results.flat())] };
		},

		async list(prefix: string): Promise<StoredObject[]> {
			const results = await Promise.all(stores.map((store) => listFrom(store, prefix)));
			const objects = new Map<string, StoredObject>();
			for (const result of results) for (const object of result) objects.set(object.key, object);
			return [...objects.values()];
		},

		async listPrimary(prefix: string): Promise<StoredObject[]> {
			return listFrom(primary, prefix);
		},

		async listPage(prefix: string, continuationToken?: string, maxKeys = 1000): Promise<{ objects: StoredObject[]; next?: string }> {
			const res = await primary.client.send(new ListObjectsV2Command({
				Bucket: primary.bucket, Prefix: prefix, ContinuationToken: continuationToken, MaxKeys: maxKeys
			}));
			return {
				objects: (res.Contents ?? [])
					.filter((o) => o.Key)
					.map((o) => ({ key: o.Key as string, size: o.Size ?? 0, lastModified: o.LastModified })),
				next: res.IsTruncated ? res.NextContinuationToken : undefined
			};
		},

		async presignPut(key: string, expiresIn = PRESIGN_EXPIRES_SECONDS): Promise<string[]> {
			return Promise.all(stores.map(({ client, bucket }) =>
				getSignedUrl(client, new PutObjectCommand({ Bucket: bucket, Key: key }), { expiresIn })
			));
		},

		async presignGet(key: string, expiresIn = PRESIGN_EXPIRES_SECONDS): Promise<string> {
			return getSignedUrl(primary.client, new GetObjectCommand({ Bucket: primary.bucket, Key: key }), { expiresIn });
		}
	};
}

export function filesStore() {
	return createStore(configuredTargets('STORAGE_READ_PROVIDER', 'STORAGE_WRITE_MIRROR_PROVIDER', false));
}

export function backupStore() {
	if (env.BACKUP_READ_PROVIDER) {
		return createStore(configuredTargets('BACKUP_READ_PROVIDER', 'BACKUP_WRITE_MIRROR_PROVIDER', true));
	}
	const mirrorName = env.BACKUP_WRITE_MIRROR_PROVIDER !== undefined
		? 'BACKUP_WRITE_MIRROR_PROVIDER'
		: 'STORAGE_WRITE_MIRROR_PROVIDER';
	return createStore(configuredTargets('STORAGE_READ_PROVIDER', mirrorName, true));
}

/** Object-key helpers shared by every route that touches chunk storage. */
export const chunkPrefix = (ownerId: string, fileId: string) => `${ownerId}/${fileId}/`;
export const chunkKey = (ownerId: string, fileId: string, index: number) =>
	`${chunkPrefix(ownerId, fileId)}chunk-${index}`;

export const contentPrefix = (file: { ownerId: string; id: string; storageKey: string }) =>
	`${file.storageKey || `${file.ownerId}/${file.id}`}/`;
export const thumbnailKey = (prefix: string, hash: string) => `${prefix}thumbnail-${hash}`;
