import { error, json } from '@sveltejs/kit';
import { z } from 'zod';
import { filesStore } from '$server/blob-store';
import { logAccess } from '$server/access-log';
import { parseBody } from '$server/validate';
import { sharedFile, verifyDownloadGrantDetails } from '$server/shared-files';
import type { RequestHandler } from './$types';

const SHARE_URL_BATCH_SIZE = 32;
const SHARE_URL_TTL_SECONDS = 120;
const requestSchema = z.object({
	grant: z.string().min(1).max(2048),
	indexes: z.array(z.number().int().min(0)).min(1).max(SHARE_URL_BATCH_SIZE)
		.refine((indexes) => new Set(indexes).size === indexes.length, 'Chunk indexes must be unique')
});

export const POST: RequestHandler = async ({ params, request, getClientAddress }) => {
	const { grant, indexes } = parseBody(requestSchema, await request.json());
	const verified = await verifyDownloadGrantDetails(grant, params.token);
	const { link, root, content: file } = await sharedFile(params.token, false, true);
	if (file.versionNumber !== verified.versionNumber) error(409, 'The shared version changed. Start the download again.');
	if (indexes.some((index) => index >= file.totalChunks)) error(400, 'Invalid chunk index');

	const remainingGrantSeconds = verified.expiresAt - Math.floor(Date.now() / 1000);
	if (remainingGrantSeconds <= 0) error(401, 'The download grant expired. Start the download again.');
	const expiresIn = Math.min(SHARE_URL_TTL_SECONDS, remainingGrantSeconds);
	const store = filesStore();
	const prefix = file.storageKey || `${root.ownerId}/${root.id}`;
	const entries = await Promise.all(indexes.map(async (index) => [
		index,
		await store.presignGet(`${prefix}/chunk-${index}`, expiresIn)
	] as const));

	if (indexes.includes(0)) {
		await logAccess({
			fileId: root.id,
			shareToken: link.token,
			action: 'DOWNLOAD',
			success: true,
			ipAddress: getClientAddress()
		});
	}

	return json({ urls: Object.fromEntries(entries) }, { headers: { 'Cache-Control': 'no-store' } });
};
