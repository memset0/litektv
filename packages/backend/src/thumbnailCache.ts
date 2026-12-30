import { getOrFetchBilibiliMeta } from "./bilibiliMeta.js";
import { type CachedThumb, getThumb, putThumb } from "./db.js";
import { getOrFetchNeteaseMeta } from "./neteaseMeta.js";
import type { Source } from "./types.js";

const TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const FETCH_TIMEOUT_MS = 8000;

const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36";

interface FetchedImage {
  mime: string;
  bytes: Buffer;
}

async function fetchImage(url: string, headers: Record<string, string> = {}): Promise<FetchedImage> {
  const res = await fetch(url, {
    headers: { "user-agent": BROWSER_UA, ...headers },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`upstream ${res.status}`);
  const ct = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (!ct.startsWith("image/")) throw new Error(`upstream non-image content-type: ${ct || "(missing)"}`);
  const ab = await res.arrayBuffer();
  return { mime: ct, bytes: Buffer.from(ab) };
}

async function fetchYouTubeThumb(videoId: string): Promise<FetchedImage> {
  return fetchImage(`https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`);
}

async function fetchBilibiliThumb(videoId: string): Promise<FetchedImage> {
  const meta = await getOrFetchBilibiliMeta(videoId);
  if (!meta.pic) throw new Error("bili metadata missing cover");
  // Bilibili returns http://; the same path works fine over https://.
  const picUrl = meta.pic.replace(/^http:\/\//i, "https://");
  return fetchImage(picUrl, { referer: "https://www.bilibili.com/" });
}

async function fetchNeteaseThumb(videoId: string): Promise<FetchedImage> {
  const meta = await getOrFetchNeteaseMeta(videoId);
  if (!meta.pic) throw new Error("ncm metadata missing cover");
  const base = meta.pic.replace(/^http:\/\//i, "https://");
  const picUrl = base.includes("?") ? base : `${base}?param=640y640`;
  return fetchImage(picUrl, { referer: "https://music.163.com/" });
}

/**
 * Read a cover from cache, or fetch + cache it on miss.
 * Throws on upstream failure; the caller decides the HTTP response status.
 */
async function fetchAndCacheThumb(
  source: Source,
  videoId: string,
): Promise<CachedThumb> {
  const now = Date.now();
  const cached = getThumb(source, videoId);
  if (cached && now - cached.fetchedAt < TTL_MS) {
    return cached;
  }
  let fetched: FetchedImage;
  try {
    fetched = source === "yt"
      ? await fetchYouTubeThumb(videoId)
      : source === "ncm"
        ? await fetchNeteaseThumb(videoId)
        : await fetchBilibiliThumb(videoId);
  } catch (e) {
    // On error, keep any stale row we have rather than poisoning the cache.
    if (cached) return cached;
    throw e;
  }
  putThumb(source, videoId, fetched.mime, fetched.bytes, now);
  return { mime: fetched.mime, bytes: fetched.bytes, fetchedAt: now };
}

// Coalesce concurrent cover requests, including the CDN download and DB write.
const pending = new Map<string, Promise<CachedThumb>>();

export async function getOrFetchThumb(source: Source, videoId: string): Promise<CachedThumb> {
  const key = `${source}:${videoId}`;
  const running = pending.get(key);
  if (running) return running;
  const request = fetchAndCacheThumb(source, videoId).finally(() => pending.delete(key));
  pending.set(key, request);
  return request;
}
