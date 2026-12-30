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
  queueReorder,
  queueTop,
  setQueueMode,
  trackNext,
  trackPrev,
} = await import("./rooms.js");

beforeAll(() => {
  initDb();
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function makeSong(owner: "a" | "b" | "c" | "d", label: string) {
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

describe("queue modes: fifo vs round-robin with pinning", () => {
  it("interleaves 3 users fairly (abcabcababbbbb) and restores FIFO when toggled back", () => {
    const room = getOrCreateRoom("rr-basic");
    // A adds 4, B adds 8, C adds 2 (a1 becomes current).
    for (const label of ["a1", "a2", "a3", "a4"]) queueAdd(room, makeSong("a", label));
    for (const label of ["b1", "b2", "b3", "b4", "b5", "b6", "b7", "b8"]) {
      queueAdd(room, makeSong("b", label));
    }
    for (const label of ["c1", "c2"]) queueAdd(room, makeSong("c", label));

    expect(room.state.current?.id).toBe("a1");
    expect(room.state.queue.map((s) => s.id)).toEqual([
      "a2", "a3", "a4", "b1", "b2", "b3", "b4", "b5", "b6", "b7", "b8", "c1", "c2",
    ]);

    // Switch to round-robin: since A is currently singing a1, B goes next!
    setQueueMode(room, "round-robin");
    expect(room.state.queueMode).toBe("round-robin");
    expect(room.state.queue.map((s) => s.id)).toEqual([
      "b1", "c1", "a2", "b2", "c2", "a3", "b3", "a4", "b4", "b5", "b6", "b7", "b8",
    ]);
    // Full playback order including current a1: a b c a b c a b a b b b b b
    const fullOwners = [room.state.current!, ...room.state.queue]
      .map((s) => s.addedBy.id?.slice(2))
      .join("");
    expect(fullOwners).toBe("abcabcababbbbb");

    // Switch back to FIFO: original FIFO order restored!
    setQueueMode(room, "fifo");
    expect(room.state.queue.map((s) => s.id)).toEqual([
      "a2", "a3", "a4", "b1", "b2", "b3", "b4", "b5", "b6", "b7", "b8", "c1", "c2",
    ]);
  });

  it("keeps newcomer ahead of the currently singing user when adding live in round-robin mode", () => {
    const room = getOrCreateRoom("rr-live-add");
    setQueueMode(room, "round-robin");

    queueAdd(room, makeSong("a", "a1")); // current
    queueAdd(room, makeSong("a", "a2"));
    queueAdd(room, makeSong("a", "a3"));
    queueAdd(room, makeSong("b", "b1"));
    queueAdd(room, makeSong("c", "c1"));
    queueAdd(room, makeSong("b", "b2"));

    expect(room.state.current?.id).toBe("a1");
    expect(room.state.queue.map((s) => s.id)).toEqual(["b1", "c1", "a2", "b2", "a3"]);

    // Advance to b1; newcomer d1 arrives while b1 is playing -> d1 gets turn before b2!
    trackNext(room);
    expect(room.state.current?.id).toBe("b1");
    queueAdd(room, makeSong("d", "d1"));
    expect(room.state.queue.map((s) => s.id)).toEqual(["c1", "a2", "d1", "b2", "a3"]);
  });

  it("supports pinning via queueTop and drag-to-top in round-robin mode", () => {
    const room = getOrCreateRoom("rr-pin");
    setQueueMode(room, "round-robin");

    queueAdd(room, makeSong("a", "a1")); // current
    queueAdd(room, makeSong("b", "b1"));
    queueAdd(room, makeSong("c", "c1"));
    queueAdd(room, makeSong("a", "a2"));
    queueAdd(room, makeSong("b", "b2"));

    // Pin b2 to the very top!
    queueTop(room, "b2");
    expect(room.state.queue[0]?.id).toBe("b2");
    expect(room.state.queue[0]?.pinned).toBe(true);

    // Adding a new song from D must NOT displace pinned b2.
    queueAdd(room, makeSong("d", "d1"));
    expect(room.state.queue[0]?.id).toBe("b2");
    expect(room.state.queue.map((s) => s.id)).toEqual(["b2", "b1", "c1", "d1", "a2"]);

    // Advancing plays b2, clears pinned, and rotates B to back so C goes next (not b1 back-to-back).
    trackNext(room);
    expect(room.state.current?.id).toBe("b2");
    expect(room.state.current?.pinned).toBeUndefined();
    expect(room.state.queue.map((s) => s.id)).toEqual(["c1", "d1", "a2", "b1"]);

    // Stepping back with trackPrev returns b2 to front (pinned) while replaying a1.
    trackPrev(room);
    expect(room.state.current?.id).toBe("a1");
    expect(room.state.queue[0]?.id).toBe("b2");
    expect(room.state.queue[0]?.pinned).toBe(true);

    // Dragging a2 to index 0 pins it above b2.
    queueReorder(room, "a2", 0);
    expect(room.state.queue[0]?.id).toBe("a2");
    expect(room.state.queue[0]?.pinned).toBe(true);
    expect(room.state.queue[1]?.id).toBe("b2");
  });
});
