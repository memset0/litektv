// netease-player.tsx — KTV audio + scrolling synced lyrics stage for NetEase Cloud Music.

import { useEffect, useMemo, useRef, useState } from "react";
import type { Song } from "@litektv/types";
import { findActiveLyricIndex, formatClock, parseLrc, type LyricLine } from "./lrc";

interface NeteaseLyricPayload {
  id: string;
  name: string;
  artists: string[];
  album: string | null;
  duration: number | null;
  fee: number | null;
  lrc: string;
  tlyric: string;
  thumb: string;
}

type AudioStage = "proxy" | "direct" | "timer";

export interface NeteasePlayerProps {
  song: Song;
}

export function NeteasePlayer({ song }: NeteasePlayerProps) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const lyricsBoxRef = useRef<HTMLDivElement | null>(null);
  const lineRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const userScrollUntilRef = useRef(0);

  const [meta, setMeta] = useState<NeteaseLyricPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [stage, setStage] = useState<AudioStage>("proxy");
  const [playing, setPlaying] = useState(false);
  const [autoplayBlocked, setAutoplayBlocked] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(song.duration ?? 0);
  const [volume, setVolume] = useState(0.85);
  const [muted, setMuted] = useState(false);
  const [offsetSec, setOffsetSec] = useState(0);

  // Reset all state on track change and fetch lyrics + metadata.
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setMeta(null);
    setStage("proxy");
    setPlaying(false);
    setAutoplayBlocked(false);
    setCurrentTime(0);
    setDuration(song.duration ?? 0);
    setOffsetSec(0);
    lineRefs.current = [];

    fetch(`/api/netease/lyric?id=${encodeURIComponent(song.videoId)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data: NeteaseLyricPayload | null) => {
        if (cancelled || !data) return;
        setMeta(data);
        if (data.duration && data.duration > 0) {
          setDuration((prev) => (prev > 0 ? prev : data.duration!));
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [song.id, song.videoId]);

  const lines: LyricLine[] = useMemo(
    () => (meta ? parseLrc(meta.lrc, meta.tlyric) : []),
    [meta?.lrc, meta?.tlyric],
  );

  // Derive fallback total duration from last lyric line if audio metadata hasn't reported one.
  const effectiveDuration = useMemo(() => {
    if (duration > 0) return duration;
    if (meta?.duration && meta.duration > 0) return meta.duration;
    if (lines.length > 0) return Math.ceil(lines[lines.length - 1].endTime);
    return 0;
  }, [duration, meta?.duration, lines]);

  // Audio source URL for current stage.
  const audioSrc = useMemo(() => {
    if (stage === "proxy") {
      return `/api/netease/audio?id=${encodeURIComponent(song.videoId)}`;
    }
    if (stage === "direct") {
      return `https://music.163.com/song/media/outer/url?id=${encodeURIComponent(song.videoId)}.mp3`;
    }
    return undefined;
  }, [stage, song.videoId]);

  // Sync volume/mute to <audio>.
  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;
    el.volume = muted ? 0 : volume;
    el.muted = muted;
  }, [volume, muted, stage]);

  // Attempt autoplay when track or audio source changes.
  useEffect(() => {
    if (stage === "timer") return;
    const el = audioRef.current;
    if (!el || !audioSrc) return;
    el.currentTime = 0;
    const p = el.play();
    if (p && typeof p.then === "function") {
      p.then(() => {
        setAutoplayBlocked(false);
      }).catch((err: unknown) => {
        // Ignore AbortError when switching src/tracks quickly.
        if (err && typeof err === "object" && "name" in err && err.name === "AbortError") {
          return;
        }
        setAutoplayBlocked(true);
      });
    }
  }, [song.id, audioSrc, stage]);

  // Smooth 60fps clock for lyrics sync (both audio mode and manual timer mode).
  useEffect(() => {
    if (!playing) return;
    let raf = 0;
    let lastPerf = performance.now();
    const tick = (nowPerf: number) => {
      const dt = (nowPerf - lastPerf) / 1000;
      lastPerf = nowPerf;
      if (stage === "timer") {
        setCurrentTime((prev) => {
          const next = prev + dt;
          if (effectiveDuration > 0 && next >= effectiveDuration) {
            setPlaying(false);
            return effectiveDuration;
          }
          return next;
        });
      } else if (audioRef.current) {
        setCurrentTime(audioRef.current.currentTime);
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, stage, effectiveDuration]);

  const lyricTime = currentTime + offsetSec;
  const activeIdx = useMemo(
    () => findActiveLyricIndex(lines, lyricTime),
    [lines, lyricTime],
  );

  // Smoothly scroll the active lyric line to the vertical center of the stage.
  useEffect(() => {
    if (activeIdx < 0) return;
    if (Date.now() < userScrollUntilRef.current) return;
    const box = lyricsBoxRef.current;
    const target = lineRefs.current[activeIdx];
    if (!box || !target) return;
    const targetTop = target.offsetTop - box.clientHeight * 0.42 + target.clientHeight / 2;
    box.scrollTo({ top: Math.max(0, targetTop), behavior: "smooth" });
  }, [activeIdx]);

  const togglePlay = () => {
    if (stage === "timer") {
      setPlaying((p) => {
        if (!p && effectiveDuration > 0 && currentTime >= effectiveDuration - 0.1) {
          setCurrentTime(0);
        }
        return !p;
      });
      setAutoplayBlocked(false);
      return;
    }
    const el = audioRef.current;
    if (!el) return;
    if (el.paused) {
      void el
        .play()
        .then(() => setAutoplayBlocked(false))
        .catch(() => setAutoplayBlocked(true));
    } else {
      el.pause();
    }
  };

  const seekTo = (sec: number) => {
    const clamped = Math.max(0, effectiveDuration > 0 ? Math.min(sec, effectiveDuration) : sec);
    setCurrentTime(clamped);
    userScrollUntilRef.current = 0;
    if (stage !== "timer" && audioRef.current) {
      try {
        audioRef.current.currentTime = clamped;
      } catch {}
    }
  };

  const handleAudioError = () => {
    setStage((prev) => {
      if (prev === "proxy") return "direct";
      if (prev === "direct") {
        setPlaying(false);
        setAutoplayBlocked(false);
        return "timer";
      }
      return prev;
    });
  };

  const coverSrc = `/api/thumb?source=ncm&id=${encodeURIComponent(song.videoId)}`;
  const displayName = meta?.name || song.title;
  const displayArtists = meta?.artists?.length ? meta.artists.join(" / ") : "";
  const pct =
    effectiveDuration > 0
      ? Math.min(100, Math.max(0, (currentTime / effectiveDuration) * 100))
      : 0;

  // Progress ratio across the currently singing line for subtle KTV sweep.
  let activeProgress = 0;
  if (activeIdx >= 0 && lines[activeIdx]) {
    const ln = lines[activeIdx];
    const span = Math.max(0.3, ln.endTime - ln.time);
    activeProgress = Math.min(100, Math.max(0, ((lyricTime - ln.time) / span) * 100));
  }

  return (
    <div className="ncm-stage">
      {/* Blurred album art backdrop */}
      <div
        className="ncm-backdrop"
        style={{ backgroundImage: `url("${coverSrc}")` }}
        aria-hidden="true"
      />
      <div className="ncm-backdrop-vignette" aria-hidden="true" />

      {stage !== "timer" && audioSrc ? (
        <audio
          ref={audioRef}
          key={`${song.id}-${stage}`}
          src={audioSrc}
          preload="auto"
          onPlay={() => {
            setPlaying(true);
            setAutoplayBlocked(false);
          }}
          onPause={() => setPlaying(false)}
          onEnded={() => setPlaying(false)}
          onLoadedMetadata={(e) => {
            const d = e.currentTarget.duration;
            if (Number.isFinite(d) && d > 0) setDuration(d);
          }}
          onTimeUpdate={(e) => {
            if (!playing) setCurrentTime(e.currentTarget.currentTime);
          }}
          onError={handleAudioError}
        />
      ) : null}

      {/* Top track header */}
      <div className="ncm-header">
        <div className={`ncm-disc ${playing ? "is-spinning" : ""}`}>
          <img
            src={coverSrc}
            alt=""
            className="ncm-disc-img"
            onError={(e) => {
              e.currentTarget.style.display = "none";
            }}
          />
          <span className="ncm-disc-hole" aria-hidden="true" />
        </div>
        <div className="ncm-track-info">
          <div className="ncm-track-name" title={displayName}>
            {displayName}
          </div>
          <div className="ncm-track-sub">
            {displayArtists ? <span>{displayArtists}</span> : null}
            {displayArtists && meta?.album ? <span className="ncm-dot">·</span> : null}
            {meta?.album ? <span className="ncm-album">{meta.album}</span> : null}
          </div>
        </div>
        <div className="ncm-mode-pill" data-stage={stage}>
          {stage === "timer"
            ? "字幕计时模式"
            : stage === "direct"
              ? "直连音频"
              : "网易云音频"}
        </div>
      </div>

      {/* Notice banner when VIP / geo-blocked audio falls back to manual lyric timer */}
      {stage === "timer" ? (
        <div className="ncm-notice">
          <span>
            该曲目为网易云 VIP / 版权受限歌曲，无法直接拉取音频；可点击下方 ▶ 独立滚动 KTV 歌词，或
          </span>
          <a
            href={`https://music.163.com/#/song?id=${encodeURIComponent(song.videoId)}`}
            target="_blank"
            rel="noreferrer"
            className="ncm-ext-link"
          >
            在网易云打开 ↗
          </a>
        </div>
      ) : null}

      {/* Center scrolling KTV lyrics viewport */}
      <div
        className="ncm-lyrics"
        ref={lyricsBoxRef}
        onWheel={() => {
          userScrollUntilRef.current = Date.now() + 2500;
        }}
        onTouchMove={() => {
          userScrollUntilRef.current = Date.now() + 2500;
        }}
      >
        {loading ? (
          <div className="ncm-lyrics-empty">正在加载歌词…</div>
        ) : lines.length === 0 ? (
          <div className="ncm-lyrics-empty">
            <div className="ncm-music-note">♪ ♪ ♪</div>
            <div>纯音乐 / 暂无滚动歌词</div>
          </div>
        ) : (
          <div className="ncm-lyrics-inner">
            <div className="ncm-lyrics-pad" aria-hidden="true" />
            {activeIdx < 0 && lines[0] && lines[0].time > 2 ? (
              <div className="ncm-intro-dots" aria-hidden="true">
                ♪ · · · ♪
              </div>
            ) : null}
            {lines.map((line, i) => {
              const isActive = i === activeIdx;
              const isPast = activeIdx >= 0 && i < activeIdx;
              return (
                <button
                  key={`${i}-${line.time}`}
                  type="button"
                  ref={(el) => {
                    lineRefs.current[i] = el;
                  }}
                  className={`ncm-line ${isActive ? "is-active" : ""} ${isPast ? "is-past" : ""}`}
                  onClick={() => seekTo(Math.max(0, line.time - offsetSec))}
                  title={`跳至 ${formatClock(line.time)}`}
                >
                  <span
                    className="ncm-line-text"
                    style={
                      isActive
                        ? ({ "--ktv-pct": `${activeProgress.toFixed(1)}%` } as React.CSSProperties)
                        : undefined
                    }
                  >
                    {line.text}
                  </span>
                  {line.trans ? <span className="ncm-line-trans">{line.trans}</span> : null}
                </button>
              );
            })}
            <div className="ncm-lyrics-pad" aria-hidden="true" />
          </div>
        )}
      </div>

      {/* Autoplay prompt if browser blocked unmuted start */}
      {autoplayBlocked && !playing && stage !== "timer" ? (
        <button
          type="button"
          className="ncm-autoplay-overlay"
          onClick={togglePlay}
        >
          <span className="ncm-autoplay-pill">▶ 点击开始播放音频与歌词</span>
        </button>
      ) : null}

      {/* Bottom transport controls */}
      <div className="ncm-controls">
        <button
          type="button"
          className={`ncm-play-btn ${playing ? "is-playing" : ""}`}
          onClick={togglePlay}
          title={playing ? "暂停" : "播放"}
          aria-label={playing ? "暂停" : "播放"}
        >
          {playing ? (
            <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor">
              <rect x="6" y="5" width="4.5" height="14" rx="1" />
              <rect x="13.5" y="5" width="4.5" height="14" rx="1" />
            </svg>
          ) : (
            <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor">
              <polygon points="7,5 20,12 7,19" />
            </svg>
          )}
        </button>

        <span className="ncm-time">{formatClock(currentTime)}</span>

        <div
          className="ncm-seek"
          role="slider"
          aria-label="播放进度"
          aria-valuemin={0}
          aria-valuemax={Math.round(effectiveDuration)}
          aria-valuenow={Math.round(currentTime)}
          tabIndex={0}
          onClick={(e) => {
            if (effectiveDuration <= 0) return;
            const rect = e.currentTarget.getBoundingClientRect();
            const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
            seekTo(ratio * effectiveDuration);
          }}
        >
          <div className="ncm-seek-rail" />
          <div className="ncm-seek-fill" style={{ width: `${pct}%` }} />
          <div className="ncm-seek-knob" style={{ left: `${pct}%` }} />
        </div>

        <span className="ncm-time">{formatClock(effectiveDuration)}</span>

        {/* Lyric timing offset nudge */}
        <div className="ncm-offset" title="微调歌词同步偏移">
          <button
            type="button"
            className="ncm-offset-btn"
            onClick={() => setOffsetSec((v) => Math.round((v - 0.5) * 10) / 10)}
          >
            -0.5s
          </button>
          <button
            type="button"
            className="ncm-offset-val"
            onClick={() => setOffsetSec(0)}
            title="重置歌词偏移"
          >
            {offsetSec === 0 ? "词0s" : `${offsetSec > 0 ? "+" : ""}${offsetSec.toFixed(1)}s`}
          </button>
          <button
            type="button"
            className="ncm-offset-btn"
            onClick={() => setOffsetSec((v) => Math.round((v + 0.5) * 10) / 10)}
          >
            +0.5s
          </button>
        </div>

        {stage !== "timer" ? (
          <div className="ncm-vol">
            <button
              type="button"
              className="ncm-vol-btn"
              onClick={() => setMuted((m) => !m)}
              title={muted ? "取消静音" : "静音"}
              aria-label={muted ? "取消静音" : "静音"}
            >
              {muted || volume === 0 ? "🔇" : "🔊"}
            </button>
            <input
              type="range"
              className="ncm-vol-range"
              min={0}
              max={1}
              step={0.05}
              value={muted ? 0 : volume}
              onChange={(e) => {
                const v = parseFloat(e.target.value);
                setVolume(v);
                if (v > 0 && muted) setMuted(false);
              }}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}
