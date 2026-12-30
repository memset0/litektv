import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "litektv-bili-test-"));
process.env.DB_PATH = join(dir, "cache.db");
const { initDb, getBilibiliMeta, putBilibiliMeta, getThumb, putThumb } = await import("./db.js");
const { getOrFetchBilibiliMeta } = await import("./bilibiliMeta.js");
const { parseRef } = await import("./parser.js");
const { getOrFetchThumb } = await import("./thumbnailCache.js");
initDb();

const data = {
  title: "视频标题", pic: "http://i0.hdslb.com/bfs/archive/test.jpg", duration: 30, cid: 101,
  pages: [
    { page: 1, part: "原唱", duration: 10, cid: 101 },
    { page: 2, part: "伴奏", duration: 20, cid: 102 },
  ],
};
const response = () => new Response(JSON.stringify({ code: 0, data }), {
  headers: { "content-type": "application/json" },
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

describe("shared persistent Bilibili metadata", () => {
  it("coalesces requests and shares metadata between pages and cover downloads", async () => {
    const fetchMock = vi.fn(async (url: string, options?: RequestInit) => {
      if (url.startsWith("https://api.bilibili.com/")) {
        expect(options?.headers).toEqual({ "user-agent": "okhttp/4.9.3", referer: "https://www.bilibili.com/" });
        expect(options?.signal).toBeInstanceOf(AbortSignal);
        return response();
      }
      expect(url).toBe("https://i0.hdslb.com/bfs/archive/test.jpg");
      return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/jpeg" } });
    });
    vi.stubGlobal("fetch", fetchMock);
    const ref = { source: "bili" as const, videoId: "BV0000000001" };
    const [p1, p2, cover, cover2] = await Promise.all([
      parseRef({ ...ref, page: 1 }), parseRef({ ...ref, page: 2 }),
      getOrFetchThumb("bili", ref.videoId), getOrFetchThumb("bili", ref.videoId),
    ]);
    expect(p1).toMatchObject({ title: "视频标题 - P1 原唱", cid: 101, duration: 10 });
    expect(p2).toMatchObject({ title: "视频标题 - P2 伴奏", cid: 102, duration: 20 });
    expect(cover.bytes).toEqual(Buffer.from([1, 2, 3]));
    expect(cover2).toEqual(cover);
    expect(fetchMock).toHaveBeenCalledTimes(2); // One API call, one image download.
    expect(getBilibiliMeta(ref.videoId)?.data).toEqual(data);
    expect(getThumb("bili", ref.videoId)?.bytes).toEqual(cover.bytes);
    await parseRef(ref);
    await getOrFetchThumb("bili", ref.videoId);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("uses aid for AV inputs", async () => {
    const fetchMock = vi.fn(async () => response());
    vi.stubGlobal("fetch", fetchMock);
    await getOrFetchBilibiliMeta("av170001");
    expect(fetchMock.mock.calls[0]).toBeDefined();
    expect(vi.mocked(fetch).mock.calls[0]?.[0]).toBe("https://api.bilibili.com/x/web-interface/view?aid=170001");
  });

  it("does not cache a failed lookup and retries after cooldown", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response("blocked", { status: 412 }))
      .mockImplementationOnce(async () => response());
    vi.stubGlobal("fetch", fetchMock);
    const id = "BV0000000002";
    await expect(getOrFetchBilibiliMeta(id)).rejects.toThrow("412");
    expect(getBilibiliMeta(id)).toBeNull();
    await expect(getOrFetchBilibiliMeta(id)).rejects.toThrow("412");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(1_800_000_031_000);
    expect(await getOrFetchBilibiliMeta(id)).toEqual(data);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("preserves expired metadata on upstream failure without marking it fresh", async () => {
    const id = "BV0000000003";
    const fetchedAt = Date.now() - 2 * 24 * 60 * 60 * 1000;
    putBilibiliMeta(id, data, fetchedAt);
    const fetchMock = vi.fn(async () => new Response("blocked", { status: 412 }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await getOrFetchBilibiliMeta(id)).toEqual(data);
    expect(await getOrFetchBilibiliMeta(id)).toEqual(data);
    expect(getBilibiliMeta(id)?.fetchedAt).toBe(fetchedAt);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rejects API risk errors and malformed success data instead of caching placeholders", async () => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: -352, message: "风控校验失败" })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, data: { title: "" } }))));
    await expect(getOrFetchBilibiliMeta("BV0000000004")).rejects.toThrow("-352");
    await expect(getOrFetchBilibiliMeta("BV0000000005")).rejects.toThrow();
    expect(getBilibiliMeta("BV0000000004")).toBeNull();
    expect(getBilibiliMeta("BV0000000005")).toBeNull();
  });

  it("keeps stale cover bytes when the CDN fails", async () => {
    const id = "BV0000000006";
    putBilibiliMeta(id, data, Date.now());
    putThumb("bili", id, "image/jpeg", Buffer.from([4, 5]), 1);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("unavailable", { status: 503 })));
    expect((await getOrFetchThumb("bili", id)).bytes).toEqual(Buffer.from([4, 5]));
    expect(getThumb("bili", id)?.fetchedAt).toBe(1);
  });

  it("serves metadata and image bytes after modules and DB are reopened without network access", async () => {
    const id = "BV0000000007";
    putBilibiliMeta(id, data, Date.now());
    putThumb("bili", id, "image/jpeg", Buffer.from([1, 2, 3]), Date.now());
    vi.resetModules();
    const freshDb = await import("./db.js");
    freshDb.initDb();
    const freshMeta = await import("./bilibiliMeta.js");
    const freshThumb = await import("./thumbnailCache.js");
    const fetchMock = vi.fn(async () => { throw new Error("offline"); });
    vi.stubGlobal("fetch", fetchMock);
    expect(await freshMeta.getOrFetchBilibiliMeta(id)).toEqual(data);
    expect((await freshThumb.getOrFetchThumb("bili", id)).bytes).toEqual(Buffer.from([1, 2, 3]));
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
