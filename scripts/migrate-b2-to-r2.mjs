import { createHash } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import {
	DeleteObjectCommand,
	GetObjectCommand,
	HeadObjectCommand,
	ListObjectsV2Command,
	PutObjectCommand,
	S3Client
} from '@aws-sdk/client-s3';

const dryRun = process.argv.includes('--dry-run');
const verifyOnly = process.argv.includes('--verify-only');
if (dryRun && verifyOnly) throw new Error('Choose either --dry-run or --verify-only');

/** @param {string} name */
function requiredEnv(name) {
	const value = process.env[name];
	if (!value) throw new Error(`${name} is not set`);
	return value;
}

function client(provider) {
	const prefix = provider === 'b2' ? 'B2' : 'R2';
	return new S3Client({
		endpoint: requiredEnv(`${prefix}_ENDPOINT`),
		region: process.env[`${prefix}_REGION`] || (provider === 'r2' ? 'auto' : 'us-west-004'),
		credentials: {
			accessKeyId: requiredEnv(provider === 'b2' ? 'B2_KEY_ID' : 'R2_ACCESS_KEY_ID'),
			secretAccessKey: requiredEnv(provider === 'b2' ? 'B2_APPLICATION_KEY' : 'R2_SECRET_ACCESS_KEY')
		},
		requestChecksumCalculation: 'WHEN_REQUIRED',
		responseChecksumValidation: 'WHEN_REQUIRED'
	});
}

async function* objectsFrom(source, bucket, prefix) {
	let token;
	do {
		const page = await source.send(new ListObjectsV2Command({
			Bucket: bucket, Prefix: prefix, ContinuationToken: token, MaxKeys: 1000
		}));
		for (const object of page.Contents ?? []) if (object.Key) {
			yield { key: object.Key, size: object.Size ?? 0 };
		}
		token = page.IsTruncated ? page.NextContinuationToken : undefined;
	} while (token);
}

async function digestObject(storage, bucket, key) {
	const result = await storage.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
	if (!result.Body) throw new Error('Object response had no body');
	const hash = createHash('sha256');
	let size = 0;
	for await (const chunk of result.Body) {
		hash.update(chunk);
		size += chunk.byteLength;
	}
	return { hash: hash.digest('hex'), size };
}

function missingObject(error) {
	return error?.name === 'NoSuchKey' || error?.name === 'NotFound' ||
		error?.$metadata?.httpStatusCode === 404;
}

async function migrateBucket(source, target, sourceBucket, targetBucket, prefix) {
	if (sourceBucket === targetBucket && process.env.B2_ENDPOINT === process.env.R2_ENDPOINT) {
		throw new Error('Source and destination resolve to the same bucket; refusing to run');
	}

	const totals = { objects: 0, bytes: 0, copied: 0, verified: 0, mismatches: 0 };
	for await (const object of objectsFrom(source, sourceBucket, prefix)) {
		totals.objects++;
		totals.bytes += object.size;
		if (dryRun) continue;

		let destination;
		try {
			destination = await digestObject(target, targetBucket, object.key);
		} catch (error) {
			if (!missingObject(error)) throw error;
		}

		if (verifyOnly) {
			if (destination) {
				const sourceHash = await digestObject(source, sourceBucket, object.key);
				if (sourceHash.size !== object.size) {
					throw new Error(`Source size changed during verification (${object.key})`);
				}
				if (destination.size === sourceHash.size && destination.hash === sourceHash.hash) {
					totals.verified++;
				} else {
					totals.mismatches++;
				}
			} else {
				totals.mismatches++;
			}
			continue;
		}
		if (destination) {
			const sourceHash = await digestObject(source, sourceBucket, object.key);
			if (sourceHash.size !== object.size) {
				throw new Error(`Source size changed during migration (${object.key})`);
			}
			if (destination.size === sourceHash.size && destination.hash === sourceHash.hash) {
				totals.verified++;
				continue;
			}
		}

		const result = await source.send(new GetObjectCommand({ Bucket: sourceBucket, Key: object.key }));
		if (!result.Body) throw new Error(`Source object response had no body (${object.key})`);
		const copyHash = createHash('sha256');
		let copySize = 0;
		const meter = new Transform({
			transform(chunk, _encoding, callback) {
				copyHash.update(chunk);
				copySize += chunk.byteLength;
				callback(null, chunk);
			}
		});
		const body = Readable.from(result.Body).pipe(meter);
		await target.send(new PutObjectCommand({
			Bucket: targetBucket, Key: object.key, Body: body, ContentLength: object.size
		}));
		const copyDigest = copyHash.digest('hex');
		if (copySize !== object.size) {
			throw new Error(`Source size changed during copy (${object.key})`);
		}
		const copied = await digestObject(target, targetBucket, object.key);
		if (copied.size !== copySize || copied.hash !== copyDigest) {
			throw new Error(`Destination verification failed (${object.key})`);
		}
		try {
			await source.send(new HeadObjectCommand({ Bucket: sourceBucket, Key: object.key }));
		} catch (error) {
			if (!missingObject(error)) throw error;
			await target.send(new DeleteObjectCommand({ Bucket: targetBucket, Key: object.key }));
			continue;
		}
		totals.copied++;
		totals.verified++;
	}

	const sourceLabel = prefix ? `${sourceBucket}/${prefix}` : sourceBucket;
	console.log(`${sourceLabel} → ${targetBucket}: ${totals.objects} objects, ${totals.bytes} bytes, ${totals.copied} copied, ${totals.verified} verified, ${totals.mismatches} mismatches`);
	if (verifyOnly && totals.mismatches > 0) {
		throw new Error(`Verification found ${totals.mismatches} missing or different destination objects`);
	}
}

const source = client('b2');
const target = client('r2');
const sourceFileBucket = requiredEnv('B2_BUCKET_NAME');
const sourceBackupBucket = process.env.B2_BACKUP_BUCKET_NAME || sourceFileBucket;
const pairs = [
	{ source: sourceFileBucket, target: requiredEnv('R2_BUCKET_NAME') },
	{
		source: sourceBackupBucket,
		target: process.env.R2_BACKUP_BUCKET_NAME || requiredEnv('R2_BUCKET_NAME'),
		prefix: sourceBackupBucket === sourceFileBucket ? '_database-backups/v1/' : undefined
	}
];
const uniquePairs = [...new Map(pairs.map((pair) => [
	`${pair.source}\u0000${pair.target}\u0000${pair.prefix ?? ''}`, pair
])).values()];

for (const pair of uniquePairs) {
	await migrateBucket(source, target, pair.source, pair.target, pair.prefix);
}

if (dryRun) console.log('Dry run only; no objects were read or changed.');
else if (verifyOnly) console.log('Verification complete; source objects were not modified.');
else console.log('Copy complete. Source buckets were not modified; rerun to sync and verify concurrent writes.');
