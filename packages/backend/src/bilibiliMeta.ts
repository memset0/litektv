import { z } from "zod";
import { getBilibiliMeta, putBilibiliMeta } from "./db.js";

const TTL_MS = 24 * 60 * 60 * 1000;
const FAILURE_COOLDOWN_MS = 30_000;
const MAX_FAILURES = 512;
const failures = new Map<string, { error: Error; retryAt: number }>();
const pending = new Map<string, Promise<BilibiliVideoMeta>>();

const optionalUrl = z.preprocess((v) => {
  if (typeof v !== "string") return undefined;
  const trimmed = v.trim();
  if (!trimmed) return undefined;
  const normalized = trimmed.startsWith("//") ? `https:${trimmed}` : trimmed;
  try {
    return new URL(normalized).toString();
  } catch {
    return undefined;
  }
}, z.string().url().optional());

// Store only video metadata, never user URL parameters or session data.
const videoSchema = z.object({
  title: z.string().min(1),
  pic: optionalUrl,
  duration: z.number().nonnegative().optional(),
  cid: z.number().int().positive().optional(),
  pages: z.array(z.object({
    page: z.number().int().positive(),
    part: z.string(),
    duration: z.number().nonnegative(),
    cid: z.number().int().positive().optional(),
  })).optional(),
});

export type BilibiliVideoMeta = z.infer<typeof videoSchema>;

/** Shared persistent cache for titles, cover URLs and all multipart pages. */
export async function getOrFetchBilibiliMeta(videoId: string): Promise<BilibiliVideoMeta> {
  if (!/^(BV[0-9A-Za-z]{10}|av\d{1,12})$/i.test(videoId)) {
    throw new Error("bad Bilibili videoId");
  }
  const now = Date.now();
  const row = getBilibiliMeta(videoId);
  const parsed = videoSchema.safeParse(row?.data);
  const cached = parsed.success ? parsed.data : undefined;
  if (cached && row && now - row.fetchedAt < TTL_MS) return cached;

  const running = pending.get(videoId);
  if (running) return running;
  const failure = failures.get(videoId);
  if (failure && now < failure.retryAt) {
    if (cached) return cached;
    throw failure.error;
  }
  failures.delete(videoId);

  const request = (async () => {
    try {
      const params = new URLSearchParams(/^av/i.test(videoId)
        ? { aid: videoId.slice(2) }
        : { bvid: videoId });
      const res = await fetch(`https://api.bilibili.com/x/web-interface/view?${params}`, {
        // Browser UAs currently trigger HTTP 412 on some server networks.
        // See ucmao/media-parser commit d3fd0b7912a3 (2026-09-16).
        headers: { "user-agent": "okhttp/4.9.3", referer: "https://www.bilibili.com/" },
        signal: AbortSignal.timeout(6000),
      });
      if (!res.ok) throw new Error(`bili view api ${res.status}`);
      const json = await res.json() as { code?: number; data?: unknown };
      if (json.code !== 0) throw new Error(`bili view api code=${json.code}`);
      const data = videoSchema.parse(json.data);
      putBilibiliMeta(videoId, data, Date.now());
      return data;
    } catch (err) {
      const error = err instanceof Error ? err : new Error("bili metadata fetch failed");
      failures.set(videoId, { error, retryAt: Date.now() + FAILURE_COOLDOWN_MS });
      if (failures.size > MAX_FAILURES) failures.delete(failures.keys().next().value!);
      if (cached) return cached;
      throw error;
    } finally {
      pending.delete(videoId);
    }
  })();
  pending.set(videoId, request);
  return request;
}
