import { NextResponse } from 'next/server';
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { bunnyDelete, bunnyUpload, getBunnyConfig } from '@/lib/storage/bunny';
import { buildMediaPath, LARGE_MEDIA_MAX_BYTES } from '@/lib/storage/upload-media';

/**
 * Browser uploads to Bunny.net. The browser can't hold the storage password,
 * so files pass through here. `uploadAccountMedia` is the only caller and
 * falls back to Supabase Storage when this answers with an error.
 */

const BUCKETS = ['chat-media', 'flow-media'];

/** Same types the Supabase buckets accept, plus what phones commonly record. */
const ALLOWED_TYPE =
  /^(image\/(png|jpeg|webp|gif)|video\/(mp4|3gpp|quicktime)|audio\/(ogg|mpeg|aac|mp4|amr|opus)|text\/plain|application\/(pdf|msword|vnd\.ms-(excel|powerpoint)|vnd\.openxmlformats-officedocument\.[a-z.]+))$/;

/** Is Bunny in use? Lets the browser skip a pointless large upload. */
export async function GET() {
  try {
    await getCurrentAccount();
    return NextResponse.json({ enabled: Boolean(getBunnyConfig()) });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const { accountId } = await getCurrentAccount();
    if (!getBunnyConfig()) {
      return NextResponse.json({ error: 'Bunny storage is off' }, { status: 501 });
    }
    const params = new URL(request.url).searchParams;
    const bucket = params.get('bucket') ?? '';
    const contentType = (request.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (!BUCKETS.includes(bucket) || !ALLOWED_TYPE.test(contentType)) {
      return NextResponse.json({ error: 'Unsupported file' }, { status: 400 });
    }
    const body = Buffer.from(await request.arrayBuffer());
    // The size check also catches a body cut short on the way (see
    // `proxyClientMaxBodySize` in next.config.ts).
    if (body.byteLength === 0 || body.byteLength !== Number(params.get('size'))) {
      return NextResponse.json({ error: 'Incomplete upload' }, { status: 400 });
    }
    if (body.byteLength > LARGE_MEDIA_MAX_BYTES) {
      return NextResponse.json({ error: 'File too large' }, { status: 413 });
    }
    const path = `${bucket}/${buildMediaPath(accountId, params.get('name') || 'file')}`;
    const publicUrl = await bunnyUpload(path, body, contentType);
    return NextResponse.json({ publicUrl, path });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function DELETE(request: Request) {
  try {
    const { accountId } = await getCurrentAccount();
    const path = new URL(request.url).searchParams.get('path') ?? '';
    const own = BUCKETS.some((bucket) => path.startsWith(`${bucket}/account-${accountId}/`));
    if (!own || path.split('/').some((part) => part === '..' || part === '.' || part === '')) {
      return NextResponse.json({ error: 'Not allowed' }, { status: 403 });
    }
    return NextResponse.json({ deleted: getBunnyConfig() ? await bunnyDelete(path) : false });
  } catch (err) {
    return toErrorResponse(err);
  }
}
