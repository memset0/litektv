import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const tmp = mkdtempSync(join(tmpdir(), "litektv-rooms-test-"));
process.env.DB_PATH = join(tmp, "rooms.db");

const { initDb } = await import("./db.js");
const {
  getOrCreateRoom,
  queueAdd,
  queueInterleave,
  queueShuffle,
  queueTop,
  trackNext,
} = await import("./rooms.js");

beforeAll(() => {
  initDb();
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function makeSong(owner: "a" | "b" | "c", label: string) {
  return {
    id: label,
    source: "bili" as const,
    videoId: `BV_${label}`,
    title: label,
    addedBy: {
      id: `u_${owner}`,
      name: owner.toUpperCase(),
      emoji: "🎤",
      anonymous: false,
    },
  };
}

describe("queue one-shot sorts: interleave and shuffle", () => {
  it("interleaves pending songs fairly (abcabcababbbbb), leaves history fixed, and allows normal top afterwards", () => {
    const room = getOrCreateRoom("sort-interleave");
    queueAdd(room, makeSong("c", "hist1"));
    queueAdd(room, makeSong("a", "a1"));
    trackNext(room); // hist1 -> history, a1 -> current

    for (const label of ["a2", "a3", "a4"]) queueAdd(room, makeSong("a", label));
    for (const label of ["b1", "b2", "b3", "b4", "b5", "b6", "b7", "b8"]) {
      queueAdd(room, makeSong("b", label));
    }
    for (const label of ["c1", "c2"]) queueAdd(room, makeSong("c", label));

    queueInterleave(room);

    // History is completely untouched.
    expect(room.state.history.map((s) => s.id)).toEqual(["hist1"]);
    expect(room.state.current?.id).toBe("a1");
    expect(room.state.queue.map((s) => s.id)).toEqual([
      "b1", "c1", "a2", "b2", "c2", "a3", "b3", "a4", "b4", "b5", "b6", "b7", "b8",
    ]);
    const fullOwners = [room.state.current!, ...room.state.queue]
      .map((s) => s.addedBy.id?.slice(2))
      .join("");
    expect(fullOwners).toBe("abcabcababbbbb");

    // Normal top still moves any song directly to index 0.
    queueTop(room, "b8");
    expect(room.state.queue[0]?.id).toBe("b8");
  });

  it("shuffles only pending queue songs and keeps current and history untouched", () => {
    const room = getOrCreateRoom("sort-shuffle");
    queueAdd(room, makeSong("a", "h1"));
    queueAdd(room, makeSong("b", "cur"));
    trackNext(room);
    for (const label of ["q1", "q2", "q3", "q4", "q5"]) {
      queueAdd(room, makeSong("c", label));
    }
    queueShuffle(room);
    expect(room.state.history.map((s) => s.id)).toEqual(["h1"]);
    expect(room.state.current?.id).toBe("cur");
    expect(new Set(room.state.queue.map((s) => s.id))).toEqual(
      new Set(["q1", "q2", "q3", "q4", "q5"]),
    );
  });
});
