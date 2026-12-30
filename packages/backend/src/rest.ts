import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import express, { type Request, type Response } from "express";
import { z } from "zod";
import { config } from "./config.js";
import {
  getOrFetchNeteaseMeta,
  isValidNeteaseSongId,
  resolveNeteaseAudioUrl,
} from "./neteaseMeta.js";
import { parseLink, parseRef } from "./parser.js";
import { RateLimiter } from "./rateLimit.js";
import { getOrFetchThumb } from "./thumbnailCache.js";

const parseLimiter = new RateLimiter(config.rateLimits.parse.perMinute);

// Accept EITHER raw share text (`url`) OR an already-canonical reference
// (`ref`). Sending both is rejected so callers pick one path explicitly.
const parseUrlBody = z.object({
  url: z.string().min(1).max(2048),
  userId: z.string().min(4).max(64).optional(),
});
const parseRefBody = z.object({
  ref: z.object({
    source: z.enum(["yt", "bili", "ncm"]),
    videoId: z.string().min(1).max(64),
    page: z.number().int().min(1).optional(),
  }),
  userId: z.string().min(4).max(64).optional(),
});

export function createRestRouter(): express.Router {
  const r = express.Router();

  r.get("/api/health", (_req, res) => {
    res.json({ ok: true, time: Date.now() });
  });

  r.post("/api/parse-link", async (req: Request, res: Response) => {
    const body = req.body as Record<string, unknown> | null;
    if (!body || typeof body !== "object") {
      res.status(400).json({ error: "bad request" });
      return;
    }
    if (body.url !== undefined && body.ref !== undefined) {
      res.status(400).json({ error: "supply either url or ref, not both" });
      return;
    }
    const refBody = body.ref !== undefined ? parseRefBody.safeParse(body) : null;
    const urlBody = body.ref === undefined ? parseUrlBody.safeParse(body) : null;
    const validated = refBody ?? urlBody;
    if (!validated || !validated.success) {
      res
        .status(400)
        .json({ error: "bad request", detail: validated?.error.flatten() });
      return;
    }
    const key = validated.data.userId ?? req.ip ?? "anon";
    if (!parseLimiter.allow(key)) {
      res.status(429).json({ error: "rate limited" });
      return;
    }
    try {
      const meta =
        "ref" in validated.data
          ? await parseRef(validated.data.ref)
          : await parseLink(validated.data.url);
      res.json(meta);
    } catch (e) {
      const msg = e instanceof Error ? e.message : "parse failed";
      res.status(400).json({ error: msg });
    }
  });

  r.get("/api/thumb", async (req: Request, res: Response) => {
    const source = req.query.source;
    const id = req.query.id;
    if (typeof source !== "string" || typeof id !== "string" || !id) {
      res.status(400).json({ error: "missing source/id" });
      return;
    }
    if (source !== "yt" && source !== "bili" && source !== "ncm") {
      res.status(400).json({ error: "bad source" });
      return;
    }
    if (id.length > 64) {
      res.status(400).json({ error: "id too long" });
      return;
    }
    try {
      const cached = await getOrFetchThumb(source, id);
      res.setHeader("content-type", cached.mime);
      res.setHeader("cache-control", "public, max-age=86400");
      res.status(200).end(cached.bytes);
    } catch (e) {
      const msg = e instanceof Error ? e.message : "thumb fetch failed";
      res.status(502).json({ error: msg });
    }
  });

  r.get("/api/netease/lyric", async (req: Request, res: Response) => {
    const id = req.query.id;
    if (typeof id !== "string" || !isValidNeteaseSongId(id)) {
      res.status(400).json({ error: "bad song id" });
      return;
    }
    try {
      const meta = await getOrFetchNeteaseMeta(id);
      res.setHeader("cache-control", "public, max-age=3600");
      res.json({
        id,
        name: meta.name,
        artists: meta.artists,
        album: meta.album ?? null,
        duration: meta.duration ?? null,
        fee: meta.fee ?? null,
        lrc: meta.lrc ?? "",
        tlyric: meta.tlyric ?? "",
        thumb: `/api/thumb?source=ncm&id=${encodeURIComponent(id)}`,
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : "lyric fetch failed";
      res.status(502).json({ error: msg });
    }
  });

  r.get("/api/netease/audio", async (req: Request, res: Response) => {
    const id = req.query.id;
    if (typeof id !== "string" || !isValidNeteaseSongId(id)) {
      res.status(400).json({ error: "bad song id" });
      return;
    }
    const controller = new AbortController();
    res.on("close", () => controller.abort());

    const fetchUpstream = async (audioUrl: string): Promise<globalThis.Response> => {
      const headers: Record<string, string> = {
        "user-agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36",
        referer: "https://music.163.com/",
      };
      if (typeof req.headers.range === "string") {
        headers.range = req.headers.range;
      }
      return fetch(audioUrl, { headers, signal: controller.signal });
    };

    try {
      let resolved = await resolveNeteaseAudioUrl(id);
      if (!resolved.url) {
        res.status(404).json({ error: "audio unavailable (vip or geo-restricted)" });
        return;
      }
      let upstream = await fetchUpstream(resolved.url);
      // Signed CDN URLs expire after ~20-30 min; re-resolve once on 403/404/410.
      if (upstream.status === 403 || upstream.status === 404 || upstream.status === 410) {
        try { await upstream.body?.cancel(); } catch {}
        resolved = await resolveNeteaseAudioUrl(id, { bypassCache: true });
        if (!resolved.url) {
          res.status(404).json({ error: "audio unavailable (vip or geo-restricted)" });
          return;
        }
        upstream = await fetchUpstream(resolved.url);
      }
      if (!upstream.ok || !upstream.body) {
        try { await upstream.body?.cancel(); } catch {}
        res.status(502).json({ error: `upstream audio ${upstream.status}` });
        return;
      }

      const ct = upstream.headers.get("content-type") || "audio/mpeg";
      const cl = upstream.headers.get("content-length");
      const cr = upstream.headers.get("content-range");
      const ar = upstream.headers.get("accept-ranges") || "bytes";
      res.status(upstream.status);
      res.setHeader("content-type", ct);
      res.setHeader("accept-ranges", ar);
      res.setHeader("cache-control", "no-store");
      if (cl) res.setHeader("content-length", cl);
      if (cr) res.setHeader("content-range", cr);
      if (resolved.freeTrialInfo) {
        res.setHeader("x-ncm-trial", `${resolved.freeTrialInfo.start}-${resolved.freeTrialInfo.end}`);
      }

      const nodeStream = Readable.fromWeb(upstream.body as unknown as NodeReadableStream);
      nodeStream.on("error", () => {
        if (!res.headersSent) res.status(502).end();
        else res.end();
      });
      nodeStream.pipe(res);
    } catch (e) {
      if (controller.signal.aborted) return;
      const msg = e instanceof Error ? e.message : "audio proxy failed";
      if (!res.headersSent) res.status(502).json({ error: msg });
    }
  });

  return r;
}
