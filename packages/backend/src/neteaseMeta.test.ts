import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "litektv-ncm-test-"));
process.env.DB_PATH = join(dir, "cache.db");
const { initDb, getNeteaseMeta, getThumb } = await import("./db.js");
const { getOrFetchNeteaseMeta } = await import("./neteaseMeta.js");
const { parseLink, parseRef } = await import("./parser.js");
const { getOrFetchThumb } = await import("./thumbnailCache.js");
initDb();

const songDetailPayload = {
  songs: [
    {
      id: 1363948882,
      name: "世间美好与你环环相扣",
      artists: [{ name: "柏松" }],
      album: {
        name: "听闻余生",
        picUrl: "http://p2.music.126.net/cover.jpg",
      },
      duration: 191960,
      fee: 8,
    },
  ],
};

const lyricPayload = {
  lrc: { lyric: "[00:28.054]偏偏秉烛夜游\n[00:31.054]午夜星辰 似奔走之友" },
  tlyric: { lyric: "" },
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("NetEase Cloud Music parsing, caching, and cover lookup", () => {
  it("parses desktop hash URLs, mobile share text, strips tracking params, and caches metadata + lyrics", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes("/api/song/detail")) {
        return new Response(JSON.stringify(songDetailPayload), {
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/song/lyric")) {
        return new Response(JSON.stringify(lyricPayload), {
          headers: { "content-type": "application/json" },
        });
      }
      if (url.startsWith("https://p2.music.126.net/cover.jpg")) {
        return new Response(new Uint8Array([9, 8, 7]), {
          headers: { "content-type": "image/jpeg" },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const parsed = await parseLink(
      "分享柏松的单曲《世间美好与你环环相扣》: https://music.163.com/#/song?id=1363948882&userid=123456&uct2=secret (来自@网易云音乐)",
    );
    expect(parsed).toEqual({
      source: "ncm",
      videoId: "1363948882",
      page: undefined,
      cid: undefined,
      title: "柏松 - 世间美好与你环环相扣",
      thumb: "/api/thumb?source=ncm&id=1363948882",
      duration: 192,
    });
    expect(JSON.stringify(parsed)).not.toContain("userid");
    expect(JSON.stringify(parsed)).not.toContain("uct2");

    // Persistent cache hit: subsequent parseRef + getOrFetchNeteaseMeta make zero extra detail/lyric calls.
    const meta = await getOrFetchNeteaseMeta("1363948882");
    expect(meta.lrc).toContain("偏偏秉烛夜游");
    expect(getNeteaseMeta("1363948882")).not.toBeNull();

    const refMeta = await parseRef({ source: "ncm", videoId: "1363948882" });
    expect(refMeta.title).toBe("柏松 - 世间美好与你环环相扣");

    const cover = await getOrFetchThumb("ncm", "1363948882");
    expect(cover.bytes).toEqual(Buffer.from([9, 8, 7]));
    expect(getThumb("ncm", "1363948882")?.bytes).toEqual(cover.bytes);
    expect(fetchMock).toHaveBeenCalledTimes(3); // 1 detail + 1 lyric + 1 cover
  });

  it("parses y.music.163.com mobile links and 163cn.tv short links", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === "https://163cn.tv/abc123") {
        return new Response("", {
          status: 302,
          headers: { location: "https://y.music.163.com/m/song?id=1456890009&dlt=0846" },
        });
      }
      if (url.includes("/api/song/detail")) {
        return new Response(
          JSON.stringify({
            songs: [
              {
                id: 1456890009,
                name: "罗生门（Follow）",
                artists: [{ name: "梨冻紧" }, { name: "Wiz_H张子豪" }],
                duration: 243754,
              },
            ],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/song/lyric")) {
        return new Response(JSON.stringify({ lrc: { lyric: "" } }), {
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const parsed = await parseLink("https://163cn.tv/abc123");
    expect(parsed.source).toBe("ncm");
    expect(parsed.videoId).toBe("1456890009");
    expect(parsed.title).toBe("梨冻紧, Wiz_H张子豪 - 罗生门（Follow）");
    expect(parsed.duration).toBe(244);
  });
});
