// urlparse.ts — parse Bilibili / YouTube URLs (incl. short links).
//
// Privacy: only canonical fields flow downstream. The original URL is
// intentionally dropped so it never lands in a queue/favorite payload.

import type { Source } from "@litektv/types";

export interface ExtractedRef {
  source: Source;
  videoId: string;
}

export interface ParsedSong {
  source: Source;
  videoId: string;
  page?: number;
  /** Bilibili per-page content-id (see `Song.cid` in @litektv/types). */
  cid?: number;
  title?: string | null;
  thumb?: string | null;
  duration?: number;
}

export function extractFromText(text: string): ExtractedRef | null {
  const t = (text || "").trim();
  // ── YouTube ────────────────────────────────────────────────
  let m = t.match(/youtu\.be\/([A-Za-z0-9_-]{6,})/i);
  if (m && m[1]) return { source: "yt", videoId: m[1].slice(0, 11) };
  m = t.match(/[?&]v=([A-Za-z0-9_-]{6,})/);
  if (m && m[1]) return { source: "yt", videoId: m[1].slice(0, 11) };
  m = t.match(/youtube\.com\/(?:shorts|embed|live)\/([A-Za-z0-9_-]{6,})/i);
  if (m && m[1]) return { source: "yt", videoId: m[1].slice(0, 11) };

  // ── Bilibili ───────────────────────────────────────────────
  m = t.match(/(BV[0-9A-Za-z]{6,})/);
  if (m && m[1]) return { source: "bili", videoId: m[1] };
  m = t.match(/\/video\/av(\d+)/i);
  if (m && m[1]) return { source: "bili", videoId: "av" + m[1] };

  // ── NetEase Cloud Music ────────────────────────────────────
  m = t.match(/(?:y\.)?music\.163\.com\/(?:#\/)?(?:m\/)?song\?(?:[^#\s]*&)?id=(\d{1,16})/i);
  if (m && m[1]) return { source: "ncm", videoId: m[1] };
  m = t.match(/(?:y\.)?music\.163\.com\/(?:#\/)?(?:m\/)?song\/(\d{1,16})/i);
  if (m && m[1]) return { source: "ncm", videoId: m[1] };
  return null;
}

async function resolveShortLink(url: string): Promise<ExtractedRef> {
  const candidates = [
    "https://api.allorigins.win/raw?url=",
    "https://corsproxy.io/?",
  ];
  let lastErr: unknown = null;
  for (const base of candidates) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 6000);
      const res = await fetch(base + encodeURIComponent(url), { signal: ctrl.signal });
      clearTimeout(t);
      if (!res.ok) { lastErr = new Error("HTTP " + res.status); continue; }
      const txt = await res.text();
      const found = extractFromText(txt);
      if (found) return found;
    } catch (e) { lastErr = e; }
  }
  const detail = lastErr instanceof Error ? lastErr.message : "代理不可用";
  throw new Error("无法解析短链：" + detail + "（请尝试粘贴完整链接）");
}

async function parseViaBackend(input: { url: string } | { ref: { source: Source; videoId: string; page?: number } }): Promise<ParsedSong> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 8000);
  let res: Response;
  try {
    res = await fetch("/api/parse-link", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
      signal: ctrl.signal,
    });
  } finally { clearTimeout(t); }
  if (!res.ok) {
    let detail = "HTTP " + res.status;
    try {
      const j = await res.json();
      if (j && typeof j.error === "string") detail = j.error;
    } catch {}
    throw new Error(detail);
  }
  const j = await res.json();
  return {
    source: j.source as Source,
    videoId: j.videoId as string,
    page: j.page,
    cid: j.cid,
    title: j.title || null,
    thumb: j.thumb || null,
    duration: j.duration,
  };
}

export async function parseAddSong(text: string): Promise<ParsedSong | ExtractedRef> {
  const trimmed = (text || "").trim();
  if (!trimmed) throw new Error("请输入链接");
  const urlMatch = trimmed.match(/https?:\/\/[^\s)\]）】"'<>]+/i);
  const candidate = urlMatch ? urlMatch[0] : trimmed;
  try { return await parseViaBackend({ url: candidate }); }
  catch (e) {
    const direct = extractFromText(candidate);
    if (direct) return direct;
    if (
      /b23\.tv\//i.test(candidate) ||
      /^https?:\/\/(www\.)?bili2233\.cn/i.test(candidate) ||
      /163cn\.tv\//i.test(candidate)
    ) {
      return resolveShortLink(candidate);
    }
    const msg = e instanceof Error && e.message ? "解析失败：" + e.message : "无法识别该链接（支持 Bilibili / YouTube / 网易云音乐）";
    throw new Error(msg);
  }
}

export interface EmbedOpts {
  startSec?: number;
  autoplay?: boolean;
  mute?: boolean;
  hideChrome?: boolean;
}

export function embedUrl(
  song: { source: Source; videoId: string; page?: number; cid?: number },
  opts: EmbedOpts = {},
): string {
  const { startSec = 0, autoplay = true, mute = false, hideChrome = false } = opts;
  if (song.source === "yt") {
    const params = new URLSearchParams({
      enablejsapi: "1",
      autoplay: autoplay ? "1" : "0",
      rel: "0",
      modestbranding: "1",
      start: String(Math.floor(startSec || 0)),
      playsinline: "1",
      origin: window.location.origin,
    });
    if (mute) params.set("mute", "1");
    if (hideChrome) params.set("controls", "0");
    return `https://www.youtube.com/embed/${song.videoId}?${params.toString()}`;
  }
  if (song.source === "bili") {
    const isBV = String(song.videoId).startsWith("BV");
    const idParam = isBV ? `bvid=${song.videoId}` : `aid=${song.videoId.replace(/^av/, "")}`;
    // Pick a single page-selector based on UA + what the song record
    // carries. Reading player.bilibili.com/player.html's inline JS, the
    // Bilibili player branches on `/AppleWebKit.*Mobile.*/`:
    //   * Desktop stays on player.html and reads `cid=N` reliably; the
    //     legacy `page=N` parameter has been verified to also work here.
    //   * Mobile redirects to www.bilibili.com/blackboard/webplayer/
    //     mbplayer.html and selects the page from `p=N` only (it ignores
    //     `cid=` and explicitly converts an incoming `page` to `p`).
    //
    // So:
    //   * mobile → `p=N`
    //   * desktop + cid → `cid=N` (most precise)
    //   * desktop + no cid → `page=N` (legacy verified-working path
    //     for queue rows that pre-date cid extraction)
    const isMobile =
      typeof navigator !== "undefined" &&
      /AppleWebKit.*Mobile.*/.test(navigator.userAgent);
    let pageSelector: string;
    if (isMobile) {
      pageSelector = `p=${song.page || 1}`;
    } else if (song.cid) {
      pageSelector = `cid=${song.cid}`;
    } else {
      pageSelector = `page=${song.page || 1}`;
    }
    const params = [
      idParam,
      pageSelector,
      `autoplay=${autoplay ? 1 : 0}`,
      `t=${Math.floor(startSec || 0)}`,
      `high_quality=1`,
      `danmaku=0`,
      `as_wide=1`,
    ].join("&");
    return `https://player.bilibili.com/player.html?${params}`;
  }
  return "about:blank";
}

export function fallbackTitle(song: { source: Source; videoId: string }): string {
  if (song.source === "yt") return `YouTube · ${song.videoId}`;
  if (song.source === "ncm") return `网易云音乐 · ${song.videoId}`;
  return `Bilibili · ${song.videoId}`;
}

export function thumbUrl(song: { source: Source; videoId: string }): string | null {
  if (song.source === "yt") return `https://i.ytimg.com/vi/${song.videoId}/hqdefault.jpg`;
  if (song.source === "ncm") return `/api/thumb?source=ncm&id=${encodeURIComponent(song.videoId)}`;
  return null;
}

export interface MetaResult {
  title: string | null;
  thumb: string | null;
}

export async function fetchMeta(song: { source: Source; videoId: string; page?: number }): Promise<MetaResult> {
  try {
    if (song.source === "yt") {
      const res = await fetch(`https://noembed.com/embed?url=https://www.youtube.com/watch?v=${song.videoId}`);
      if (res.ok) {
        const j = await res.json();
        return { title: j.title || null, thumb: j.thumbnail_url || thumbUrl(song) };
      }
    } else if (song.source === "bili" || song.source === "ncm") {
      const meta = await parseViaBackend({ ref: {
        source: song.source, videoId: song.videoId, page: song.page,
      } });
      // Keep the existing title if the backend is still returning a placeholder.
      const fallback = song.source === "ncm" ? `网易云音乐 ${song.videoId}` : `Bilibili ${song.videoId}`;
      return { title: meta.title && meta.title !== fallback ? meta.title : null, thumb: meta.thumb || null };
    }
  } catch {}
  return { title: null, thumb: thumbUrl(song) };
}
