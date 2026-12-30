import { z } from "zod";
import { getNeteaseMeta, putNeteaseMeta } from "./db.js";

const TTL_MS = 24 * 60 * 60 * 1000;
const FAILURE_COOLDOWN_MS = 30_000;
const MAX_FAILURES = 512;
const AUDIO_URL_TTL_MS = 10 * 60 * 1000;

const NCM_HEADERS = {
  "user-agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36",
  referer: "https://music.163.com/",
};

const failures = new Map<string, { error: Error; retryAt: number }>();
const pending = new Map<string, Promise<NeteaseSongMeta>>();
const audioUrlCache = new Map<
  string,
  { url: string | null; freeTrialInfo?: { start: number; end: number } | null; expiresAt: number }
>();

const optionalUrl = z.preprocess((v) => {
  if (typeof v !== "string") return undefined;
  const trimmed = v.trim();
  if (!trimmed) return undefined;
  const normalized = trimmed.startsWith("//")
    ? `https:${trimmed}`
    : trimmed.replace(/^http:\/\//i, "https://");
  try {
    return new URL(normalized).toString();
  } catch {
    return undefined;
  }
}, z.string().url().optional());

const neteaseMetaSchema = z.object({
  name: z.string().min(1),
  artists: z.array(z.string().min(1)).default([]),
  album: z.string().optional(),
  pic: optionalUrl,
  duration: z.number().nonnegative().optional(),
  fee: z.number().int().optional(),
  lrc: z.string().optional(),
  tlyric: z.string().optional(),
});

export type NeteaseSongMeta = z.infer<typeof neteaseMetaSchema>;

export function isValidNeteaseSongId(songId: string): boolean {
  return /^\d{1,16}$/.test(songId);
}

export function formatNeteaseTitle(meta: Pick<NeteaseSongMeta, "name" | "artists">): string {
  return meta.artists.length > 0 ? `${meta.artists.join(", ")} - ${meta.name}` : meta.name;
}

/** Shared persistent cache for NetEase song detail (title, artists, cover, duration) and lyrics. */
export async function getOrFetchNeteaseMeta(songId: string): Promise<NeteaseSongMeta> {
  if (!isValidNeteaseSongId(songId)) {
    throw new Error("bad NetEase songId");
  }
  const now = Date.now();
  const row = getNeteaseMeta(songId);
  const parsed = neteaseMetaSchema.safeParse(row?.data);
  const cached = parsed.success ? parsed.data : undefined;
  if (cached && row && now - row.fetchedAt < TTL_MS) return cached;

  const running = pending.get(songId);
  if (running) return running;
  const failure = failures.get(songId);
  if (failure && now < failure.retryAt) {
    if (cached) return cached;
    throw failure.error;
  }
  failures.delete(songId);

  const request = (async () => {
    try {
      const [detailRes, lyricRes] = await Promise.all([
        fetch(`https://music.163.com/api/song/detail/?ids=${encodeURIComponent(`[${songId}]`)}`, {
          headers: NCM_HEADERS,
          signal: AbortSignal.timeout(6000),
        }),
        fetch(`https://music.163.com/api/song/lyric?id=${songId}&lv=1&kv=1&tv=-1`, {
          headers: NCM_HEADERS,
          signal: AbortSignal.timeout(6000),
        }).catch(() => null),
      ]);

      if (!detailRes.ok) throw new Error(`ncm detail api ${detailRes.status}`);
      const detailJson = (await detailRes.json()) as {
        songs?: Array<{
          name?: string;
          artists?: Array<{ name?: string }>;
          album?: { name?: string; picUrl?: string };
          duration?: number;
          fee?: number;
        }>;
      };
      const song = detailJson.songs?.[0];
      if (!song?.name) throw new Error("ncm song not found");

      let lrc: string | undefined;
      let tlyric: string | undefined;
      if (lyricRes?.ok) {
        try {
          const lj = (await lyricRes.json()) as {
            lrc?: { lyric?: string };
            tlyric?: { lyric?: string };
          };
          if (lj.lrc?.lyric?.trim()) lrc = lj.lrc.lyric;
          if (lj.tlyric?.lyric?.trim()) tlyric = lj.tlyric.lyric;
        } catch {
          // lyrics are optional; keep song metadata
        }
      }

      const raw = {
        name: song.name.trim(),
        artists: (song.artists ?? [])
          .map((a) => (a?.name ?? "").trim())
          .filter((a) => a.length > 0),
        album: song.album?.name?.trim() || undefined,
        pic: song.album?.picUrl,
        duration:
          typeof song.duration === "number" && song.duration > 0
            ? Math.round(song.duration / 1000)
            : undefined,
        fee: typeof song.fee === "number" ? song.fee : undefined,
        lrc,
        tlyric,
      };
      const data = neteaseMetaSchema.parse(raw);
      putNeteaseMeta(songId, data, Date.now());
      return data;
    } catch (err) {
      const error = err instanceof Error ? err : new Error("ncm metadata fetch failed");
      failures.set(songId, { error, retryAt: Date.now() + FAILURE_COOLDOWN_MS });
      if (failures.size > MAX_FAILURES) failures.delete(failures.keys().next().value!);
      if (cached) return cached;
      throw error;
    } finally {
      pending.delete(songId);
    }
  })();
  pending.set(songId, request);
  return request;
}

export interface ResolvedNeteaseAudio {
  url: string | null;
  freeTrialInfo?: { start: number; end: number } | null;
}

/**
 * Resolve a playable upstream MP3/M4A CDN URL for a NetEase track.
 * Tries the player/url endpoint first, then falls back to the classic
 * outer/url redirect. Returns `{ url: null }` for VIP/geo-blocked tracks.
 */
export async function resolveNeteaseAudioUrl(
  songId: string,
  opts: { bypassCache?: boolean } = {},
): Promise<ResolvedNeteaseAudio> {
  if (!isValidNeteaseSongId(songId)) {
    throw new Error("bad NetEase songId");
  }
  const now = Date.now();
  if (!opts.bypassCache) {
    const cached = audioUrlCache.get(songId);
    if (cached && now < cached.expiresAt) {
      return { url: cached.url, freeTrialInfo: cached.freeTrialInfo };
    }
  }

  let url: string | null = null;
  let freeTrialInfo: { start: number; end: number } | null = null;

  try {
    const res = await fetch(
      `https://music.163.com/api/song/enhance/player/url?ids=${encodeURIComponent(`[${songId}]`)}&br=320000`,
      { headers: NCM_HEADERS, signal: AbortSignal.timeout(6000) },
    );
    if (res.ok) {
      const json = (await res.json()) as {
        data?: Array<{
          url?: string | null;
          code?: number;
          freeTrialInfo?: { start: number; end: number } | null;
        }>;
      };
      const item = json.data?.[0];
      if (item?.url && typeof item.url === "string") {
        url = item.url.replace(/^http:\/\//i, "https://");
        freeTrialInfo = item.freeTrialInfo ?? null;
      }
    }
  } catch {
    // fall through to outer/url
  }

  if (!url) {
    try {
      const res = await fetch(
        `https://music.163.com/song/media/outer/url?id=${songId}.mp3`,
        {
          method: "GET",
          redirect: "manual",
          headers: NCM_HEADERS,
          signal: AbortSignal.timeout(6000),
        },
      );
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        if (loc && !/\/404(?:[?#]|$)/i.test(loc)) {
          url = loc.replace(/^http:\/\//i, "https://");
        }
      }
    } catch {
      // unavailable
    }
  }

  audioUrlCache.set(songId, {
    url,
    freeTrialInfo,
    expiresAt: now + (url ? AUDIO_URL_TTL_MS : FAILURE_COOLDOWN_MS),
  });
  if (audioUrlCache.size > 512) {
    audioUrlCache.delete(audioUrlCache.keys().next().value!);
  }
  return { url, freeTrialInfo };
}
