import { config } from "./config.js";
import { deleteRoom as dbDeleteRoom, loadAllRooms, saveRoom as dbSaveRoom } from "./db.js";
import { isFallbackTitle, parseRef } from "./parser.js";
import type { DanmakuMsg, RoomState, Song, UserPresence } from "./types.js";
import { now, uuid } from "./util.js";

export interface Room {
  state: RoomState;
  lastActivity: number;
  subscribers: Set<(state: RoomState) => void>;
}

const rooms = new Map<string, Room>();

/** Hydrate the in-memory map from the SQLite store. Call once on startup. */
export function restoreRooms(): void {
  for (const p of loadAllRooms()) {
    rooms.set(p.slug, {
      state: { ...p.state, slug: p.slug },
      lastActivity: p.lastActivity,
      subscribers: new Set(),
    });
  }
}

function blankState(slug: string): RoomState {
  return {
    slug,
    current: null,
    queue: [],
    history: [],
    users: {},
    danmaku: [],
    rev: 0,
  };
}

function ownerKey(song: Pick<Song, "addedBy">): string {
  if (song.addedBy?.id) return `id:${song.addedBy.id}`;
  return `name:${song.addedBy?.emoji ?? ""}|${song.addedBy?.name ?? ""}`;
}

export function getRoom(slug: string): Room | undefined {
  return rooms.get(slug);
}

export function getOrCreateRoom(slug: string): Room {
  let r = rooms.get(slug);
  if (!r) {
    r = {
      state: blankState(slug),
      lastActivity: now(),
      subscribers: new Set(),
    };
    rooms.set(slug, r);
  }
  return r;
}

function bump(room: Room) {
  room.state.rev += 1;
  room.lastActivity = now();
  try {
    dbSaveRoom(room.state.slug, room.state, room.lastActivity);
  } catch {
    // persistence is best-effort; never block a mutation
  }
  for (const fn of room.subscribers) {
    try {
      fn(room.state);
    } catch {
      // ignore
    }
  }
}

export function setUser(room: Room, userId: string, profile: Omit<UserPresence, "lastSeen">) {
  room.state.users[userId] = { ...profile, lastSeen: now() };
  bump(room);
}

export function touchUser(room: Room, userId: string) {
  const u = room.state.users[userId];
  if (u) {
    u.lastSeen = now();
    room.lastActivity = now();
  }
}

export function pruneOfflineUsers(room: Room) {
  const cutoff = now() - config.presenceOnlineMs;
  let changed = false;
  for (const [id, u] of Object.entries(room.state.users)) {
    if (u.lastSeen < cutoff) {
      delete room.state.users[id];
      changed = true;
    }
  }
  if (changed) bump(room);
}

export function queueAdd(room: Room, song: Omit<Song, "id" | "addedAt"> & { id?: string }) {
  const fullSong: Song = {
    ...song,
    id: song.id ?? uuid(),
    addedAt: now(),
  };
  if (!room.state.current) {
    room.state.current = fullSong;
  } else {
    room.state.queue.push(fullSong);
  }
  bump(room);
}

export function queueRemove(room: Room, id: string) {
  const idx = room.state.queue.findIndex((s) => s.id === id);
  if (idx < 0) return;
  room.state.queue.splice(idx, 1);
  bump(room);
}

export function queueMove(room: Room, id: string, delta: -1 | 1) {
  const q = room.state.queue;
  const idx = q.findIndex((s) => s.id === id);
  if (idx < 0) return;
  const target = idx + delta;
  if (target < 0 || target >= q.length) return;
  const [item] = q.splice(idx, 1);
  q.splice(target, 0, item!);
  bump(room);
}

export function queueTop(room: Room, id: string) {
  const q = room.state.queue;
  const idx = q.findIndex((s) => s.id === id);
  if (idx <= 0) return;
  const [item] = q.splice(idx, 1);
  q.unshift(item!);
  bump(room);
}

export function queueReorder(room: Room, id: string, toIndex: number) {
  const q = room.state.queue;
  const idx = q.findIndex((s) => s.id === id);
  if (idx < 0) return;
  const clamped = Math.max(0, Math.min(toIndex, q.length - 1));
  if (clamped === idx) return;
  const [item] = q.splice(idx, 1);
  q.splice(clamped, 0, item!);
  bump(room);
}

export function queueShuffle(room: Room) {
  const q = room.state.queue;
  for (let i = q.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [q[i], q[j]] = [q[j]!, q[i]!];
  }
  bump(room);
}

/**
 * One-shot sort: interleave pending queue songs fairly by person (abcabcabab...),
 * preserving each person's relative song order and leaving `history` untouched.
 * If someone is currently singing, they rotate to the back of the first round so
 * another singer goes next.
 */
export function queueInterleave(room: Room) {
  const q = room.state.queue;
  if (q.length < 2) return;

  const buckets = new Map<string, Song[]>();
  const owners: string[] = [];
  for (const s of q) {
    const k = ownerKey(s);
    let list = buckets.get(k);
    if (!list) {
      list = [];
      buckets.set(k, list);
      owners.push(k);
    }
    list.push(s);
  }
  if (owners.length < 2) return;

  let cycle = owners;
  if (room.state.current) {
    const curOwner = ownerKey(room.state.current);
    if (buckets.has(curOwner)) {
      cycle = [...owners.filter((k) => k !== curOwner), curOwner];
    }
  }

  const next: Song[] = [];
  let remaining = true;
  while (remaining) {
    remaining = false;
    for (const k of cycle) {
      const list = buckets.get(k);
      if (list && list.length > 0) {
        next.push(list.shift()!);
        if (list.length > 0) remaining = true;
      }
    }
  }
  room.state.queue = next;
  bump(room);
}

export function queueClear(room: Room) {
  room.state.queue = [];
  bump(room);
}

export function trackNext(room: Room) {
  if (room.state.current) {
    const finished: Song = { ...room.state.current, finishedAt: now() };
    room.state.history.push(finished);
  }
  room.state.current = room.state.queue.shift() ?? null;
  bump(room);
}

export function trackPrev(room: Room) {
  const prev = room.state.history.pop();
  if (!prev) return;
  if (room.state.current) {
    const c = { ...room.state.current };
    delete c.finishedAt;
    room.state.queue.unshift(c);
  }
  delete prev.finishedAt;
  room.state.current = prev;
  bump(room);
}

export function trackMeta(
  room: Room,
  id: string,
  patch: Partial<Pick<Song, "title" | "thumb" | "duration" | "cid">>,
) {
  let matched = false;
  const apply = (s: Song) => {
    matched = true;
    if (patch.title !== undefined) s.title = patch.title;
    if (patch.thumb !== undefined) s.thumb = patch.thumb;
    if (patch.duration !== undefined) s.duration = patch.duration;
    if (patch.cid !== undefined) s.cid = patch.cid;
  };
  if (room.state.current?.id === id) apply(room.state.current);
  for (const s of room.state.queue) if (s.id === id) apply(s);
  for (const s of room.state.history) if (s.id === id) apply(s);
  if (matched) bump(room);
}

/** Best-effort repair of generated placeholder titles in restored rooms. */
export async function repairFallbackTitles(): Promise<void> {
  for (const room of rooms.values()) {
    const songs: Song[] = [];
    if (room.state.current) songs.push(room.state.current);
    songs.push(...room.state.queue, ...room.state.history);
    for (const s of songs) {
      if (!isFallbackTitle(s.title, s.source, s.videoId)) continue;
      try {
        const meta = await parseRef({
          source: s.source,
          videoId: s.videoId,
          page: s.source === "bili" ? s.page : undefined,
        });
        if (!isFallbackTitle(meta.title, s.source, s.videoId)) {
          trackMeta(room, s.id, {
            title: meta.title,
            duration: s.duration ?? meta.duration,
            cid: s.cid ?? meta.cid,
          });
        }
      } catch {
        // best-effort; leave song untouched on failure
      }
    }
  }
}

export function pushDanmaku(room: Room, msg: DanmakuMsg) {
  room.state.danmaku.push(msg);
  if (room.state.danmaku.length > config.danmakuRingSize) {
    room.state.danmaku.splice(0, room.state.danmaku.length - config.danmakuRingSize);
  }
  bump(room);
}

export function gcRooms() {
  const cutoff = now() - config.roomTtlMs;
  for (const [slug, room] of rooms) {
    if (room.lastActivity < cutoff && room.subscribers.size === 0) {
      rooms.delete(slug);
      try { dbDeleteRoom(slug); } catch {}
    }
  }
}

export function listRooms(): string[] {
  return [...rooms.keys()];
}
