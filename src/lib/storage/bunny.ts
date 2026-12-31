import type { MirrorStorage } from "@/lib/whatsapp/mirror-inbound-media";

/**
 * Bunny.net storage for chat media (photos, videos, voice notes, files).
 * Server-only: the storage password must never reach the browser.
 *
 * Off until all of BUNNY_STORAGE_ZONE, BUNNY_STORAGE_PASSWORD and
 * BUNNY_CDN_URL are set; until then, and whenever Bunny fails, media goes to
 * Supabase Storage as before. Files already in Supabase keep their URLs.
 *
 * Object layout: <zone>/<bucket>/account-<account_id>/...
 */
interface BunnyConfig {
  apiBase: string;
  password: string;
  cdnUrl: string;
}

/** Bunny has no 16 MB bucket limit, but files pass through server memory. */
export const BUNNY_MAX_BYTES = 100 * 1024 * 1024;

const UPLOAD_TIMEOUT_MS = 120_000;
const REQUEST_TIMEOUT_MS = 20_000;

export function getBunnyConfig(): BunnyConfig | null {
  const zone = process.env.BUNNY_STORAGE_ZONE?.trim();
  const password = process.env.BUNNY_STORAGE_PASSWORD?.trim();
  const cdn = process.env.BUNNY_CDN_URL?.trim().replace(/\/+$/, "");
  if (!zone || !password || !cdn) return null;
  const host = process.env.BUNNY_STORAGE_HOST?.trim() || "sg.storage.bunnycdn.com";
  return {
    apiBase: `https://${host}/${encodeURIComponent(zone)}`,
    password,
    cdnUrl: /^https?:\/\//.test(cdn) ? cdn : `https://${cdn}`,
  };
}

const encodePath = (path: string) => path.split("/").map(encodeURIComponent).join("/");

function requireConfig(): BunnyConfig {
  const config = getBunnyConfig();
  if (!config) throw new Error("Bunny storage is not configured");
  return config;
}

/** Uploads (or overwrites) a file and returns its public CDN address. */
export async function bunnyUpload(
  path: string,
  body: Uint8Array | Buffer,
  contentType: string,
): Promise<string> {
  const config = requireConfig();
  // Bunny otherwise guesses from the extension and serves voice notes
  // (.oga, .opus, .amr, .aac) as plain downloads. Web pages sent by a
  // customer stay downloads.
  const servedAs = /^(text\/html|application\/xhtml\+xml|image\/svg\+xml)$/.test(contentType)
    ? "application/octet-stream"
    : contentType;
  const res = await fetch(`${config.apiBase}/${encodePath(path)}`, {
    method: "PUT",
    headers: {
      AccessKey: config.password,
      "Content-Type": servedAs,
      "Override-Content-Type": servedAs,
    },
    body: body as BodyInit,
    signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Bunny upload failed (${res.status})`);
  return `${config.cdnUrl}/${encodePath(path)}`;
}

export async function bunnyDelete(path: string): Promise<boolean> {
  // Bunny deletes a whole folder when the path ends in "/".
  if (!path || path.endsWith("/")) return false;
  const config = requireConfig();
  const res = await fetch(`${config.apiBase}/${encodePath(path)}`, {
    method: "DELETE",
    headers: { AccessKey: config.password },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  return res.ok;
}

interface BunnyObject {
  ObjectName: string;
  IsDirectory: boolean;
  Length: number;
  DateCreated: string;
}

/** Files under `prefix` created before `cutoffMs`, up to `maxFiles`. */
export async function bunnyListExpired(
  prefix: string,
  cutoffMs: number,
  maxFiles = 5000,
): Promise<{ path: string; size: number }[]> {
  const config = requireConfig();
  const expired: { path: string; size: number }[] = [];
  const folders = [prefix];
  while (folders.length > 0 && expired.length < maxFiles) {
    const dir = folders.shift()!;
    const res = await fetch(`${config.apiBase}/${encodePath(dir)}/`, {
      headers: { AccessKey: config.password, Accept: "application/json" },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (res.status === 404) continue;
    if (!res.ok) throw new Error(`Bunny list failed (${res.status})`);
    for (const item of (await res.json()) as BunnyObject[]) {
      const path = `${dir}/${item.ObjectName}`;
      if (item.IsDirectory) {
        folders.push(path);
        continue;
      }
      // Dates come without a time zone; read them as UTC.
      const created = Date.parse(
        /(Z|[+-]\d\d:\d\d)$/.test(item.DateCreated) ? item.DateCreated : `${item.DateCreated}Z`,
      );
      if (created < cutoffMs && expired.length < maxFiles) {
        expired.push({ path, size: item.Length || 0 });
      }
    }
  }
  return expired;
}

/**
 * Storage for media received by the webhooks: Bunny first, Supabase when
 * Bunny is off or fails, so an attachment is never lost to an outage.
 */
export function mediaStorage(supabaseStorage: MirrorStorage): MirrorStorage {
  if (!getBunnyConfig()) return supabaseStorage;
  const bunnyUrls = new Map<string, string>();
  return {
    from(bucket) {
      return {
        async upload(path, body, options) {
          try {
            bunnyUrls.set(path, await bunnyUpload(`${bucket}/${path}`, body, options.contentType));
            return { error: null };
          } catch (err) {
            console.warn("[bunny] using Supabase instead:", err instanceof Error ? err.message : err);
            return supabaseStorage.from(bucket).upload(path, body, options);
          }
        },
        getPublicUrl(path) {
          const publicUrl = bunnyUrls.get(path);
          return publicUrl
            ? { data: { publicUrl } }
            : supabaseStorage.from(bucket).getPublicUrl(path);
        },
      };
    },
  };
}

/** Largest received file worth copying with the storage in use. */
export function maxMirrorBytes(supabaseLimit: number): number {
  return getBunnyConfig() ? BUNNY_MAX_BYTES : supabaseLimit;
}
