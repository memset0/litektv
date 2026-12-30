/**
 * CLI: update the title of a song in a live room's current/queue/history list
 * (for songs not starred in favorites). Enqueues a row into `room_meta_patches`,
 * which the running backend drains automatically via PRAGMA data_version and
 * broadcasts over WebSocket without requiring a browser reload or restart.
 *
 * Usage:
 *   setRoomSongMeta <slug> <songId> --title "作者 - 曲名" [--apply]
 *
 * Local-shell only. No HTTP / WS exposure.
 */

import { parseArgs } from "node:util";
import { enqueueRoomMetaPatch, initDb, loadAllRooms } from "./db.js";
import type { Song } from "./types.js";

function findSongInRoom(
  slug: string,
  songId: string,
): { bucket: "current" | "queue" | "history"; song: Song } | null {
  const room = loadAllRooms().find((r) => r.slug === slug);
  if (!room) return null;
  if (room.state.current?.id === songId) {
    return { bucket: "current", song: room.state.current };
  }
  const q = room.state.queue.find((s) => s.id === songId);
  if (q) return { bucket: "queue", song: q };
  const h = room.state.history.find((s) => s.id === songId);
  if (h) return { bucket: "history", song: h };
  return null;
}

function main() {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    strict: true,
    options: {
      title: { type: "string" },
      apply: { type: "boolean" },
    },
  });
  if (positionals.length < 2 || !values.title || !values.title.trim()) {
    console.error(
      'usage: setRoomSongMeta <slug> <songId> --title "作者 - 曲名" [--apply]',
    );
    process.exit(2);
  }
  const slug = positionals[0]!;
  const songId = positionals[1]!;
  const nextTitle = values.title.trim();

  initDb();
  const found = findSongInRoom(slug, songId);
  if (!found) {
    console.error(`no song ${songId} found in room ${slug}`);
    process.exit(1);
  }

  console.log(`# target: room=${slug} [${found.bucket}] ${found.song.source} ${found.song.videoId} p${found.song.page ?? 0} (${songId})`);
  console.log(`# before: ${JSON.stringify(found.song.title)}`);
  console.log(`# after : ${JSON.stringify(nextTitle)}`);

  if (!values.apply) {
    console.log("");
    console.log("dry-run only — re-run with --apply to enqueue live update");
    return;
  }

  enqueueRoomMetaPatch(slug, songId, nextTitle);
  console.log("enqueued (live backend will apply & broadcast within ~1.5s)");
}

main();
