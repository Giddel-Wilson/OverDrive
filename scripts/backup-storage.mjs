import { S3Client, PutObjectCommand, GetObjectCommand, ListObjectsV2Command, DeleteObjectsCommand } from '@aws-sdk/client-s3';

/** @param {string} name */
export function requiredEnv(name) {
	const value = process.env[name];
	if (!value) throw new Error(`${name} is not set`);
	return value;
}

/** @param {string} value @param {string} name */
function validateProvider(value, name) {
	if (value !== 'b2' && value !== 'r2') throw new Error(`${name} must be "b2" or "r2"`);
	return value;
}

function providerConfig(provider) {
	const prefix = provider === 'b2' ? 'B2' : 'R2';
	const bucket = provider === 'b2'
		? process.env.B2_BACKUP_BUCKET_NAME || requiredEnv('B2_BUCKET_NAME')
		: process.env.R2_BACKUP_BUCKET_NAME || requiredEnv('R2_BUCKET_NAME');
	const client = new S3Client({
		endpoint: requiredEnv(`${prefix}_ENDPOINT`),
		region: process.env[`${prefix}_REGION`] || (provider === 'r2' ? 'auto' : 'us-west-004'),
		credentials: {
			accessKeyId: requiredEnv(provider === 'b2' ? 'B2_KEY_ID' : 'R2_ACCESS_KEY_ID'),
			secretAccessKey: requiredEnv(provider === 'b2' ? 'B2_APPLICATION_KEY' : 'R2_SECRET_ACCESS_KEY')
		},
		requestChecksumCalculation: 'WHEN_REQUIRED',
		responseChecksumValidation: 'WHEN_REQUIRED'
	});
	return { provider, bucket, client };
}

export function backupStorage() {
	const primaryProvider = validateProvider(
		process.env.BACKUP_READ_PROVIDER || process.env.STORAGE_READ_PROVIDER || 'b2',
		'BACKUP_READ_PROVIDER'
	);
	const mirrorValue = process.env.BACKUP_WRITE_MIRROR_PROVIDER ?? process.env.STORAGE_WRITE_MIRROR_PROVIDER;
	const mirrorProvider = mirrorValue ? validateProvider(mirrorValue, 'BACKUP_WRITE_MIRROR_PROVIDER') : null;
	if (mirrorProvider === primaryProvider) throw new Error('Backup write mirror must differ from the backup read provider');
	const targets = [primaryProvider, ...(mirrorProvider ? [mirrorProvider] : [])].map(providerConfig);
	const primary = targets[0];

	return {
		/** @param {string} key @param {ArrayBuffer} bytes */
		async set(key, bytes) {
			await Promise.all(targets.map(({ client, bucket }) =>
				client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: new Uint8Array(bytes) }))
			));
		},
		/** @param {string} key */
		async get(key) {
			const result = await primary.client.send(new GetObjectCommand({ Bucket: primary.bucket, Key: key }));
			if (!result.Body) return null;
			return Uint8Array.from(await result.Body.transformToByteArray()).buffer;
		},
		/** @param {string} prefix @param {string} [token] @param {number} [maxKeys] */
		async listPage(prefix, token, maxKeys = 1000) {
			const result = await primary.client.send(new ListObjectsV2Command({
				Bucket: primary.bucket, Prefix: prefix, ContinuationToken: token, MaxKeys: maxKeys
			}));
			return {
				objects: (result.Contents ?? []).filter((o) => o.Key).map((o) => ({
					key: /** @type {string} */ (o.Key), size: o.Size ?? 0, lastModified: o.LastModified
				})),
				next: result.IsTruncated ? result.NextContinuationToken : undefined
			};
		},
		/** @param {string[]} keys */
		async deleteMany(keys) {
			const results = await Promise.all(targets.map(async ({ client, bucket }) => {
				/** @type {string[]} */
				const failed = [];
				for (let i = 0; i < keys.length; i += 1000) {
					const batch = keys.slice(i, i + 1000);
					try {
						const result = await client.send(new DeleteObjectsCommand({
							Bucket: bucket, Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true }
						}));
						for (const issue of result.Errors ?? []) if (issue.Key) failed.push(issue.Key);
					} catch {
						failed.push(...batch);
					}
				}
				return failed;
			}));
			return { failed: [...new Set(results.flat())] };
		}
	};
}
