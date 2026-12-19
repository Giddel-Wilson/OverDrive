import { S3Client, PutBucketCorsCommand, GetBucketCorsCommand } from '@aws-sdk/client-s3';

const origins = process.argv.slice(2).filter((value) => /^https?:\/\//.test(value));
const required = ['R2_ENDPOINT', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET_NAME'];
const missing = required.filter((name) => !process.env[name]);

if (missing.length || origins.length === 0) {
	console.error([
		missing.length ? `Missing env vars: ${missing.join(', ')}` : '',
		origins.length === 0 ? 'Give at least one allowed origin, e.g.:' : '',
		origins.length === 0 ? '  npm run r2:cors -- https://your-app.vercel.app' : ''
	].filter(Boolean).join('\n'));
	process.exit(1);
}

const client = new S3Client({
	region: process.env.R2_REGION || 'auto',
	endpoint: process.env.R2_ENDPOINT,
	credentials: {
		accessKeyId: process.env.R2_ACCESS_KEY_ID,
		secretAccessKey: process.env.R2_SECRET_ACCESS_KEY
	},
	requestChecksumCalculation: 'WHEN_REQUIRED',
	responseChecksumValidation: 'WHEN_REQUIRED'
});
const Bucket = process.env.R2_BUCKET_NAME;
const rules = [{
	ID: 'overdrive-browser-chunks',
	AllowedOrigins: origins,
	AllowedMethods: ['PUT', 'GET', 'HEAD'],
	AllowedHeaders: ['*'],
	ExposeHeaders: ['ETag'],
	MaxAgeSeconds: 3600
}];

try {
	await client.send(new PutBucketCorsCommand({ Bucket, CORSConfiguration: { CORSRules: rules } }));
	const { CORSRules } = await client.send(new GetBucketCorsCommand({ Bucket }));
	console.log(`CORS set on R2 bucket "${Bucket}". Allowed origins:`);
	for (const rule of CORSRules ?? []) {
		console.log(`  ${rule.AllowedOrigins?.join(', ')}  [${rule.AllowedMethods?.join(', ')}]`);
	}
} catch (err) {
	console.error(`Could not set R2 CORS: ${err?.name ?? 'Error'} — ${err?.message ?? err}`);
	process.exit(1);
}
