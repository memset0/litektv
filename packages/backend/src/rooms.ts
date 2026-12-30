import { config } from "./config.js";
import { deleteRoom as dbDeleteRoom, loadAllRooms, saveRoom as dbSaveRoom } from "./db.js";
import { isFallbackTitle, parseRef } from "./parser.js";
import type { DanmakuMsg, QueueMode, RoomState, Song, UserPresence } from "./types.js";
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
    queueMode: "fifo",
    roundRobinOrder: [],
  };
}

function ownerKey(song: Pick<Song, "addedBy">): string {
  if (song.addedBy?.id) return `id:${song.addedBy.id}`;
  return `name:${song.addedBy?.emoji ?? ""}|${song.addedBy?.name ?? ""}`;
}

function ensureFifoOrders(queue: Song[]): void {
  let maxOrder = 0;
  for (const s of queue) {
    if (typeof s.fifoOrder === "number" && Number.isFinite(s.fifoOrder)) {
      if (s.fifoOrder > maxOrder) maxOrder = s.fifoOrder;
    }
  }
  for (const s of queue) {
    if (typeof s.fifoOrder !== "number" || !Number.isFinite(s.fifoOrder)) {
      maxOrder += 1;
      s.fifoOrder = maxOrder;
    }
  }
}

function nextFifoOrder(queue: Song[]): number {
  let maxOrder = 0;
  for (const s of queue) {
    if (typeof s.fifoOrder === "number" && s.fifoOrder > maxOrder) {
      maxOrder = s.fifoOrder;
    }
  }
  return maxOrder + 1;
}

function minFifoOrder(queue: Song[]): number {
  let minOrder = 1;
  let hasAny = false;
  for (const s of queue) {
    if (typeof s.fifoOrder === "number" && (!hasAny || s.fifoOrder < minOrder)) {
      minOrder = s.fifoOrder;
      hasAny = true;
    }
  }
  return hasAny ? minOrder : 1;
}

function rotateOwnerToBack(state: RoomState, key: string): void {
  const order = (state.roundRobinOrder ?? []).filter((k) => k !== key);
  order.push(key);
  state.roundRobinOrder = order;
}

/**
 * Reorder `state.queue` in-place for round-robin mode:
 *  - Explicitly pinned songs stay at the very front in their relative order.
 *  - Unpinned songs are grouped by owner (each owner's songs stay in their
 *    relative order) and interleaved round-by-round according to
 *    `state.roundRobinOrder` (with newly-seen owners appended in first-seen order).
 */
function applyRoundRobin(state: RoomState): void {
  const pinned: Song[] = [];
  const buckets = new Map<string, Song[]>();
  const firstSeen: string[] = [];

  for (const s of state.queue) {
    if (s.pinned) {
      pinned.push(s);
      continue;
    }
    const k = ownerKey(s);
    let list = buckets.get(k);
    if (!list) {
      list = [];
      buckets.set(k, list);
      firstSeen.push(k);
    }
    list.push(s);
  }

  // Build active turn cycle: existing roundRobinOrder entries that still have
  // unpinned songs, with newly-seen owners inserted ahead of the currently
  // singing owner (if that owner is at the tail) so newcomers get a turn
  // before the current singer goes twice in a row.
  const activeSet = new Set(firstSeen);
  const existing = (state.roundRobinOrder ?? []).filter((k) => activeSet.has(k));
  const existingSet = new Set(existing);
  const newcomers = firstSeen.filter((k) => !existingSet.has(k));
  const currentOwner = state.current ? ownerKey(state.current) : null;
  let cycle: string[];
  if (
    newcomers.length > 0 &&
    currentOwner &&
    existing.length > 0 &&
    existing[existing.length - 1] === currentOwner
  ) {
    cycle = [...existing.slice(0, -1), ...newcomers, currentOwner];
  } else {
    cycle = [...existing, ...newcomers];
  }

  // Prune stale owners that have no songs left (keep current's owner at the
  // tail so they don't immediately jump ahead when they add their next song).
  const nextOrder = [...cycle];
  if (currentOwner && !activeSet.has(currentOwner)) {
    nextOrder.push(currentOwner);
  }
  state.roundRobinOrder = nextOrder;

  const interleaved: Song[] = [];
  let remaining = true;
  while (remaining) {
    remaining = false;
    for (const k of cycle) {
      const list = buckets.get(k);
      if (list && list.length > 0) {
        interleaved.push(list.shift()!);
        if (list.length > 0) remaining = true;
      }
    }
  }

  state.queue = [...pinned, ...interleaved];
}

export function setQueueMode(room: Room, mode: QueueMode): void {
  const currentMode: QueueMode = room.state.queueMode ?? "fifo";
  if (currentMode === mode) return;

  ensureFifoOrders(room.state.queue);
  room.state.queueMode = mode;

  if (mode === "round-robin") {
    // Seed turn cycle from current queue order, placing whoever is currently
    // singing at the back so the next person gets the next turn.
    const seen: string[] = [];
    for (const s of room.state.queue) {
      const k = ownerKey(s);
      if (!seen.includes(k)) seen.push(k);
    }
    if (room.state.current) {
      const curOwner = ownerKey(room.state.current);
      const filtered = seen.filter((k) => k !== curOwner);
      filtered.push(curOwner);
      room.state.roundRobinOrder = filtered;
    } else {
      room.state.roundRobinOrder = seen;
    }
    applyRoundRobin(room.state);
  } else {
    // Switch back to FIFO: keep any pinned songs at the front (in their pinned
    // order), restore unpinned songs to ascending fifoOrder, and clear pinned.
    const pinned = room.state.queue.filter((s) => s.pinned);
    const rest = room.state.queue
      .filter((s) => !s.pinned)
      .sort((a, b) => (a.fifoOrder ?? 0) - (b.fifoOrder ?? 0));
    room.state.queue = [...pinned, ...rest];
    for (const s of room.state.queue) {
      delete s.pinned;
    }
    room.state.queue.forEach((s, idx) => {
      s.fifoOrder = idx + 1;
    });
  }
  bump(room);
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
  ensureFifoOrders(room.state.queue);
  const fullSong: Song = {
    ...song,
    id: song.id ?? uuid(),
    addedAt: now(),
    fifoOrder: nextFifoOrder(room.state.queue),
  };
  delete fullSong.pinned;
  if (!room.state.current) {
    room.state.current = fullSong;
    rotateOwnerToBack(room.state, ownerKey(fullSong));
  } else {
    room.state.queue.push(fullSong);
    if (room.state.queueMode === "round-robin") {
      applyRoundRobin(room.state);
    }
  }
  bump(room);
}

export function queueRemove(room: Room, id: string) {
  const idx = room.state.queue.findIndex((s) => s.id === id);
  if (idx < 0) return;
  room.state.queue.splice(idx, 1);
  if (room.state.queueMode === "round-robin") {
    applyRoundRobin(room.state);
  }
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
  if (room.state.queueMode !== "round-robin") {
    q.forEach((s, i) => {
      s.fifoOrder = i + 1;
    });
  }
  bump(room);
}

export function queueTop(room: Room, id: string) {
  const q = room.state.queue;
  const idx = q.findIndex((s) => s.id === id);
  if (idx <= 0) return;
  const [item] = q.splice(idx, 1);
  if (!item) return;
  if (room.state.queueMode === "round-robin") {
    item.pinned = true;
    q.unshift(item);
    applyRoundRobin(room.state);
  } else {
    item.fifoOrder = minFifoOrder(q) - 1;
    q.unshift(item);
  }
  bump(room);
}

export function queueReorder(room: Room, id: string, toIndex: number) {
  const q = room.state.queue;
  const idx = q.findIndex((s) => s.id === id);
  if (idx < 0) return;
  const clamped = Math.max(0, Math.min(toIndex, q.length - 1));
  if (clamped === idx) return;
  const [item] = q.splice(idx, 1);
  if (!item) return;
  q.splice(clamped, 0, item);

  if (room.state.queueMode === "round-robin") {
    const pinnedCount = q.filter((s) => s.pinned && s.id !== item.id).length;
    if (clamped === 0 || clamped < pinnedCount) {
      item.pinned = true;
    } else {
      delete item.pinned;
      // Preserve the dragged item's new order relative to the same owner's songs.
      const k = ownerKey(item);
      const sameOwner = q.filter((s) => !s.pinned && ownerKey(s) === k);
      const sortedOrders = sameOwner
        .map((s) => s.fifoOrder ?? 0)
        .sort((a, b) => a - b);
      sameOwner.forEach((s, i) => {
        s.fifoOrder = sortedOrders[i]!;
      });
    }
    applyRoundRobin(room.state);
  } else {
    q.forEach((s, i) => {
      s.fifoOrder = i + 1;
    });
  }
  bump(room);
}

export function queueShuffle(room: Room) {
  const q = room.state.queue;
  const shuffleArr = <T,>(arr: T[]) => {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [arr[i], arr[j]] = [arr[j]!, arr[i]!];
    }
  };
  if (room.state.queueMode === "round-robin") {
    const pinned = q.filter((s) => s.pinned);
    const unpinned = q.filter((s) => !s.pinned);
    shuffleArr(unpinned);
    const owners = [...new Set(unpinned.map((s) => ownerKey(s)))];
    shuffleArr(owners);
    room.state.roundRobinOrder = owners;
    room.state.queue = [...pinned, ...unpinned];
    applyRoundRobin(room.state);
  } else {
    shuffleArr(q);
    q.forEach((s, i) => {
      s.fifoOrder = i + 1;
    });
  }
  bump(room);
}

export function queueClear(room: Room) {
  room.state.queue = [];
  bump(room);
}

export function trackNext(room: Room) {
  if (room.state.current) {
    const finished: Song = { ...room.state.current, finishedAt: now() };
    delete finished.pinned;
    room.state.history.push(finished);
  }
  const next = room.state.queue.shift() ?? null;
  if (next) {
    delete next.pinned;
    rotateOwnerToBack(room.state, ownerKey(next));
  }
  room.state.current = next;
  if (room.state.queueMode === "round-robin") {
    applyRoundRobin(room.state);
  }
  bump(room);
}

export function trackPrev(room: Room) {
  const prev = room.state.history.pop();
  if (!prev) return;
  if (room.state.current) {
    const c = { ...room.state.current };
    delete c.finishedAt;
    if (room.state.queueMode === "round-robin") {
      c.pinned = true;
    }
    room.state.queue.unshift(c);
  }
  delete prev.finishedAt;
  delete prev.pinned;
  room.state.current = prev;
  if (room.state.queueMode === "round-robin") {
    applyRoundRobin(room.state);
  }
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
