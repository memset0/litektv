// lrc.ts — parse NetEase / standard LRC timestamped lyrics (+ optional tlyric translation).

export interface LyricLine {
  time: number; // seconds
  endTime: number; // seconds
  text: string;
  trans?: string;
}

const TIME_TAG_RE = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
const OFFSET_RE = /^\[offset:\s*([+-]?\d+)\s*\]$/i;

interface RawEntry {
  time: number;
  text: string;
}

function parseSingleLrc(raw: string): RawEntry[] {
  if (!raw || !raw.trim()) return [];
  let offsetSec = 0;
  const entries: RawEntry[] = [];

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const offMatch = line.match(OFFSET_RE);
    if (offMatch) {
      const ms = parseInt(offMatch[1], 10);
      if (Number.isFinite(ms)) offsetSec = ms / 1000;
      continue;
    }

    const times: number[] = [];
    TIME_TAG_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = TIME_TAG_RE.exec(line)) !== null) {
      const min = parseInt(m[1], 10);
      const sec = parseInt(m[2], 10);
      const fracStr = m[3] ?? "";
      let frac = 0;
      if (fracStr.length === 1) frac = parseInt(fracStr, 10) / 10;
      else if (fracStr.length === 2) frac = parseInt(fracStr, 10) / 100;
      else if (fracStr.length >= 3) frac = parseInt(fracStr.slice(0, 3), 10) / 1000;
      times.push(Math.max(0, min * 60 + sec + frac + offsetSec));
    }
    if (times.length === 0) continue;

    const text = line.replace(TIME_TAG_RE, "").trim();
    if (!text) continue;
    for (const t of times) {
      entries.push({ time: t, text });
    }
  }

  entries.sort((a, b) => a.time - b.time);
  return entries;
}

export function parseLrc(lrcRaw: string, tlyricRaw?: string): LyricLine[] {
  const main = parseSingleLrc(lrcRaw);
  if (main.length === 0) return [];
  const trans = tlyricRaw ? parseSingleLrc(tlyricRaw) : [];

  // Merge translated lines by closest timestamp within 0.25s.
  let ti = 0;
  const lines: LyricLine[] = main.map((entry, idx) => {
    let matchedTrans: string | undefined;
    if (trans.length > 0) {
      while (ti < trans.length - 1 && trans[ti].time < entry.time - 0.25) {
        ti += 1;
      }
      if (ti < trans.length && Math.abs(trans[ti].time - entry.time) <= 0.25) {
        matchedTrans = trans[ti].text;
      }
    }
    const nextTime = idx + 1 < main.length ? main[idx + 1].time : entry.time + 5;
    return {
      time: entry.time,
      endTime: Math.max(entry.time + 0.3, nextTime),
      text: entry.text,
      trans: matchedTrans,
    };
  });

  return lines;
}

export function findActiveLyricIndex(lines: LyricLine[], timeSec: number): number {
  if (lines.length === 0 || timeSec < lines[0].time) return -1;
  let lo = 0;
  let hi = lines.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].time <= timeSec) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

export function formatClock(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "0:00";
  const whole = Math.floor(sec);
  const m = Math.floor(whole / 60);
  const s = whole % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}
