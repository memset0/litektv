import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const tmp = mkdtempSync(join(tmpdir(), "litektv-db-test-"));
const dbPath = join(tmp, "test.db");

// Configure DB_PATH BEFORE importing the modules under test, since `config`
// is captured at module load.
process.env.DB_PATH = dbPath;

const dbModule = await import("./db.js");
const {
  initDb,
  addFavorite,
  listFavorites,
  findFavorite,
  getDbDataVersion,
  enqueueRoomMetaPatch,
  drainRoomMetaPatches,
} = dbModule;

beforeAll(() => {
  initDb();
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const ALICE = { id: "u_alice", name: "Alice", emoji: "🎤" };
const BOB = { id: "u_bob", name: "Bob", emoji: "👻" };

describe("favorites are global (site-wide) and add-only", () => {
  it("adding the same song twice keeps one row and preserves the first starrer", () => {
    const fav = {
      source: "bili" as const,
      videoId: "BV_dedupe_1",
      page: 0,
      title: "Original",
      thumb: null,
      duration: 100,
      addedBy: ALICE,
      addedAt: 1_700_000_000_000,
    };
    const r1 = addFavorite(fav);
    const r2 = addFavorite({
      ...fav,
      title: "Other",
      addedBy: BOB,
      addedAt: 1_999_999_999_999,
    });
    expect(r1.inserted).toBe(true);
    expect(r2.inserted).toBe(false);
    const row = findFavorite("bili", "BV_dedupe_1", 0);
    expect(row).toBeTruthy();
    expect(row!.addedAt).toBe(1_700_000_000_000);
    expect(row!.title).toBe("Original");
    expect(row!.addedBy?.name).toBe("Alice");
  });

  it("Bilibili p=2 and p=3 are separate favorites", () => {
    addFavorite({ source: "bili", videoId: "BV_p", page: 2, title: "P2", thumb: null, addedBy: ALICE, addedAt: 1, duration: undefined });
    addFavorite({ source: "bili", videoId: "BV_p", page: 3, title: "P3", thumb: null, addedBy: BOB, addedAt: 2, duration: undefined });
    const all = listFavorites();
    const matching = all.filter((f) => f.videoId === "BV_p");
    expect(matching).toHaveLength(2);
    expect(new Set(matching.map((f) => f.page))).toEqual(new Set([2, 3]));
  });

  it("favorites list is shared site-wide; both starrers appear in the same listFavorites() result", () => {
    addFavorite({ source: "yt", videoId: "shared_1", page: 0, title: "shared by alice", thumb: null, addedBy: ALICE, addedAt: 10 });
    addFavorite({ source: "yt", videoId: "shared_2", page: 0, title: "shared by bob", thumb: null, addedBy: BOB, addedAt: 20 });
    // listFavorites() takes no owner key — there's only one global list.
    const list = listFavorites();
    expect(list.some((f) => f.videoId === "shared_1")).toBe(true);
    expect(list.some((f) => f.videoId === "shared_2")).toBe(true);
  });

  it("detects out-of-connection writes via PRAGMA data_version and drains room meta patches", () => {
    const v0 = getDbDataVersion();
    const other = new Database(dbPath);
    try {
      other.prepare(
        "UPDATE favorites SET display_title = ? WHERE source = ? AND video_id = ? AND page = ?",
      ).run("Updated Externally", "yt", "shared_1", 0);
      other.prepare(
        "INSERT INTO room_meta_patches (slug, song_id, title, created_at) VALUES (?, ?, ?, ?)",
      ).run("999999", "song-1", "Artist - Title", Date.now());
    } finally {
      other.close();
    }
    expect(getDbDataVersion()).toBeGreaterThan(v0);
    const drained = drainRoomMetaPatches();
    expect(drained).toHaveLength(1);
    expect(drained[0]).toMatchObject({ slug: "999999", songId: "song-1", title: "Artist - Title" });
    expect(drainRoomMetaPatches()).toHaveLength(0);

    enqueueRoomMetaPatch("999999", "song-2", "Artist 2 - Title 2");
    expect(drainRoomMetaPatches()).toHaveLength(1);
  });
});
