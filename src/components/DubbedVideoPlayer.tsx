import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  Languages,
  Pause,
  Play,
  RotateCcw,
  Subtitles,
  Volume2,
  VolumeX,
} from "lucide-react";
import { formatAudioDuration } from "../utils/audio";
import { estimateSpeechDurationSeconds } from "../utils/exportFormats";
import {
  buildFacebookEmbedUrlWithMute,
  TimedCue,
} from "../utils/videoPlatforms";
import {
  buildWordTimingsForCue,
  computeCueAndWordFromSpeechChar,
  enrichCuesWithWordTimings,
  getActiveCueAndWordAtTime,
  splitBlockIntoSynchronizedCues,
  SynchronizedCue,
} from "../utils/videoSync";

export interface WatchableLanguageTrack {
  targetLangCode: string;
  targetLangLabel: string;
  translatedText: string;
  audioUrl: string | null;
  durationSeconds: number;
  cues?: SynchronizedCue[];
}

interface DubbedVideoPlayerProps {
  sourceKind: "youtube" | "facebook" | "local_video";
  youtubeVideoId?: string;
  facebookEmbedUrl?: string;
  nativeVideoUrl?: string | null;
  title: string;
  sourceTranscript: string;
  sourceCues?: TimedCue[];
  detectedSourceLang?: string;
  tracks: WatchableLanguageTrack[];
  selectedWatchLang: string;
  onChangeWatchLang: (langCode: string) => void;
}

interface YtPlayerInstance {
  playVideo: () => void;
  pauseVideo: () => void;
  seekTo: (seconds: number, allowSeekAhead: boolean) => void;
  mute: () => void;
  unMute: () => void;
  isMuted?: () => boolean;
  setVolume: (vol: number) => void;
  getVolume?: () => number;
  getPlaybackRate?: () => number;
  getCurrentTime: () => number;
  getDuration: () => number;
  getPlayerState: () => number;
  destroy: () => void;
}

declare global {
  interface Window {
    YT?: {
      Player: new (
        el: HTMLElement,
        opts: {
          videoId: string;
          width?: string | number;
          height?: string | number;
          playerVars?: Record<string, string | number>;
          events?: {
            onReady?: (e: { target: YtPlayerInstance }) => void;
            onStateChange?: (e: {
              data: number;
              target: YtPlayerInstance;
            }) => void;
          };
        }
      ) => YtPlayerInstance;
      PlayerState?: {
        ENDED: number;
        PLAYING: number;
        PAUSED: number;
        BUFFERING: number;
      };
    };
    onYouTubeIframeAPIReady?: () => void;
  }
}

let ytApiPromise: Promise<void> | null = null;

function ensureYouTubeIframeApi(): Promise<void> {
  if (typeof window === "undefined") return Promise.resolve();
  if (window.YT?.Player) return Promise.resolve();
  if (ytApiPromise) return ytApiPromise;

  ytApiPromise = new Promise<void>((resolve) => {
    const prevCallback = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      prevCallback?.();
      resolve();
    };
    if (
      !document.querySelector(
        'script[src="https://www.youtube.com/iframe_api"]'
      )
    ) {
      const tag = document.createElement("script");
      tag.src = "https://www.youtube.com/iframe_api";
      tag.async = true;
      document.head.appendChild(tag);
    }
  });
  return ytApiPromise;
}

function enforceNativeVideoAudioState(
  videoEl: HTMLVideoElement | null,
  isDubbedActive: boolean
) {
  if (!videoEl) return;
  if (isDubbedActive) {
    videoEl.muted = true;
    videoEl.volume = 0;
  } else {
    videoEl.muted = false;
    videoEl.volume = 1;
  }
}

function enforceYouTubeAudioState(
  yt: YtPlayerInstance | null,
  isDubbedActive: boolean
) {
  if (!yt) return;
  try {
    if (isDubbedActive) {
      if (!yt.isMuted || !yt.isMuted()) {
        yt.mute();
      }
      yt.setVolume(0);
    } else {
      yt.unMute();
      yt.setVolume(100);
    }
  } catch {
    // Ignore transient YouTube API errors before mount completes
  }
}

export const DubbedVideoPlayer: React.FC<DubbedVideoPlayerProps> = ({
  sourceKind,
  youtubeVideoId,
  facebookEmbedUrl,
  nativeVideoUrl,
  title,
  sourceTranscript,
  sourceCues,
  detectedSourceLang,
  tracks,
  selectedWatchLang,
  onChangeWatchLang,
}) => {
  const playerInstanceId = useId();
  const nativeVideoRef = useRef<HTMLVideoElement | null>(null);
  const ytContainerRef = useRef<HTMLDivElement | null>(null);
  const ytPlayerRef = useRef<YtPlayerInstance | null>(null);
  const dubAudioRef = useRef<HTMLAudioElement | null>(null);

  const [ytReady, setYtReady] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [videoDuration, setVideoDuration] = useState(0);
  const [dubAudioDuration, setDubAudioDuration] = useState(0);
  const [showSubtitles, setShowSubtitles] = useState(true);
  const [isBrowserSpeaking, setIsBrowserSpeaking] = useState(false);
  const [speechCharIndex, setSpeechCharIndex] = useState<number | null>(null);

  const activeTrack = useMemo(
    () => tracks.find((t) => t.targetLangCode === selectedWatchLang) || null,
    [tracks, selectedWatchLang]
  );

  const isDubbedActive =
    selectedWatchLang !== "original" && Boolean(activeTrack);
  const usesNativeVideo = Boolean(nativeVideoUrl);
  const usesYouTubeApi =
    !usesNativeVideo && sourceKind === "youtube" && Boolean(youtubeVideoId);
  const usesFacebookIframe =
    !usesNativeVideo && sourceKind === "facebook" && Boolean(facebookEmbedUrl);

  // Keep latest dubbing state in a ref so YouTube IFrame API & native video callbacks never read stale closures
  const latestSyncRef = useRef({
    isDubbedActive,
    activeTrack,
    isPlaying,
  });
  latestSyncRef.current = {
    isDubbedActive,
    activeTrack,
    isPlaying,
  };

  // Reset track-specific audio metadata & speech char pointer on track switch
  useEffect(() => {
    setDubAudioDuration(0);
    setSpeechCharIndex(null);
  }, [selectedWatchLang, activeTrack?.audioUrl]);

  // Append mute=1 on Facebook embed whenever a translated language is selected so two voices never play together
  const effectiveFacebookEmbedUrl = useMemo(() => {
    if (!facebookEmbedUrl) return undefined;
    return buildFacebookEmbedUrlWithMute(facebookEmbedUrl, isDubbedActive);
  }, [facebookEmbedUrl, isDubbedActive]);

  const effectiveDuration = useMemo(() => {
    if (videoDuration > 0) return videoDuration;
    if (dubAudioDuration > 0) return dubAudioDuration;
    if (activeTrack?.cues?.length) {
      return activeTrack.cues[activeTrack.cues.length - 1].endSec;
    }
    if (activeTrack?.durationSeconds) return activeTrack.durationSeconds;
    if (sourceCues?.length) {
      return sourceCues[sourceCues.length - 1].endSec;
    }
    return estimateSpeechDurationSeconds(sourceTranscript);
  }, [
    videoDuration,
    dubAudioDuration,
    activeTrack,
    sourceCues,
    sourceTranscript,
  ]);

  const activeCues = useMemo<SynchronizedCue[]>(() => {
    if (activeTrack) {
      if (activeTrack.cues && activeTrack.cues.length > 0) {
        return activeTrack.cues.map((c) => ({
          startSec: c.startSec,
          endSec: c.endSec,
          text: c.text,
          words:
            c.words && c.words.length > 0
              ? c.words
              : buildWordTimingsForCue(c.text, c.startSec, c.endSec),
        }));
      }
      const dur =
        dubAudioDuration > 0
          ? dubAudioDuration
          : videoDuration > 0
            ? videoDuration
            : activeTrack.durationSeconds ||
              estimateSpeechDurationSeconds(activeTrack.translatedText);
      return splitBlockIntoSynchronizedCues(activeTrack.translatedText, 0, dur);
    }
    if (sourceCues && sourceCues.length > 0) {
      return enrichCuesWithWordTimings(sourceCues);
    }
    if (sourceTranscript.trim()) {
      const dur =
        videoDuration > 0
          ? videoDuration
          : estimateSpeechDurationSeconds(sourceTranscript);
      return splitBlockIntoSynchronizedCues(sourceTranscript, 0, dur);
    }
    return [];
  }, [
    activeTrack,
    dubAudioDuration,
    sourceCues,
    sourceTranscript,
    videoDuration,
  ]);

  const activeCueState = useMemo(() => {
    if (isBrowserSpeaking && speechCharIndex !== null) {
      return computeCueAndWordFromSpeechChar(activeCues, speechCharIndex);
    }
    return getActiveCueAndWordAtTime(activeCues, currentTime);
  }, [activeCues, currentTime, isBrowserSpeaking, speechCharIndex]);

  // Pause video + dubbed playback if another audio preview starts elsewhere in the studio
  useEffect(() => {
    const handleOtherAudioStarted = (ev: Event) => {
      const custom = ev as CustomEvent<{ sourceId?: string }>;
      if (custom.detail?.sourceId === playerInstanceId) return;
      if (nativeVideoRef.current && !nativeVideoRef.current.paused) {
        nativeVideoRef.current.pause();
      }
      if (ytPlayerRef.current && ytReady) {
        try {
          ytPlayerRef.current.pauseVideo();
        } catch {
          // ignore transient pause errors
        }
      }
      dubAudioRef.current?.pause();
      if (typeof window !== "undefined" && "speechSynthesis" in window) {
        window.speechSynthesis.cancel();
      }
      setIsPlaying(false);
      setIsBrowserSpeaking(false);
      setSpeechCharIndex(null);
    };
    window.addEventListener(
      "voxtrad:audio-playback-start",
      handleOtherAudioStarted
    );
    return () => {
      window.removeEventListener(
        "voxtrad:audio-playback-start",
        handleOtherAudioStarted
      );
    };
  }, [playerInstanceId, ytReady]);

  // Stop any browser TTS when switching language or unmounting
  useEffect(() => {
    return () => {
      if (typeof window !== "undefined" && "speechSynthesis" in window) {
        window.speechSynthesis.cancel();
      }
      setIsBrowserSpeaking(false);
      setSpeechCharIndex(null);
    };
  }, [selectedWatchLang]);

  // Strictly enforce original audio mute/unmute and dubbed audio sync whenever language changes
  useEffect(() => {
    enforceNativeVideoAudioState(nativeVideoRef.current, isDubbedActive);
    if (ytReady) {
      enforceYouTubeAudioState(ytPlayerRef.current, isDubbedActive);
    }

    const audioEl = dubAudioRef.current;
    if (!audioEl) return;

    if (!isDubbedActive || !activeTrack?.audioUrl) {
      audioEl.pause();
      return;
    }

    let syncTime = currentTime;
    if (nativeVideoRef.current) {
      syncTime = nativeVideoRef.current.currentTime;
    } else if (ytPlayerRef.current && ytReady) {
      try {
        syncTime = ytPlayerRef.current.getCurrentTime();
      } catch {
        // keep currentTime
      }
    }

    if (Number.isFinite(syncTime) && syncTime >= 0) {
      try {
        if (!audioEl.duration || syncTime < audioEl.duration) {
          audioEl.currentTime = syncTime;
        }
      } catch {
        // metadata not loaded yet
      }
    }

    if (isPlaying) {
      window.dispatchEvent(
        new CustomEvent("voxtrad:audio-playback-start", {
          detail: { sourceId: playerInstanceId },
        })
      );
      audioEl.play().catch(() => {});
    }
  }, [isDubbedActive, activeTrack?.audioUrl, ytReady, isPlaying, playerInstanceId]);

  // Initialize YouTube IFrame Player API when viewing a YouTube video
  useEffect(() => {
    if (!usesYouTubeApi || !youtubeVideoId || !ytContainerRef.current) {
      setYtReady(false);
      return;
    }

    let cancelled = false;
    setYtReady(false);

    ensureYouTubeIframeApi().then(() => {
      if (cancelled || !ytContainerRef.current || !window.YT?.Player) return;

      ytPlayerRef.current?.destroy();
      const mountEl = document.createElement("div");
      ytContainerRef.current.innerHTML = "";
      ytContainerRef.current.appendChild(mountEl);

      ytPlayerRef.current = new window.YT.Player(mountEl, {
        videoId: youtubeVideoId,
        width: "100%",
        height: "100%",
        playerVars: {
          rel: 0,
          modestbranding: 1,
          playsinline: 1,
          mute: latestSyncRef.current.isDubbedActive ? 1 : 0,
          origin: window.location.origin,
        },
        events: {
          onReady: (ev) => {
            if (cancelled) return;
            setYtReady(true);
            try {
              const dur = ev.target.getDuration();
              if (dur > 0) setVideoDuration(dur);
              enforceYouTubeAudioState(
                ev.target,
                latestSyncRef.current.isDubbedActive
              );
            } catch {
              // ignore
            }
          },
          onStateChange: (ev) => {
            if (cancelled) return;
            const YTState = window.YT?.PlayerState;
            const playingState = YTState ? YTState.PLAYING : 1;
            const pausedState = YTState ? YTState.PAUSED : 2;
            const endedState = YTState ? YTState.ENDED : 0;
            const bufferingState = YTState ? YTState.BUFFERING : 3;

            const latest = latestSyncRef.current;
            enforceYouTubeAudioState(ev.target, latest.isDubbedActive);

            const audioEl = dubAudioRef.current;
            const nowTime = ev.target.getCurrentTime?.() || 0;
            setCurrentTime(nowTime);

            if (ev.data === playingState) {
              setIsPlaying(true);
              if (typeof window !== "undefined" && "speechSynthesis" in window) {
                window.speechSynthesis.cancel();
              }
              setIsBrowserSpeaking(false);
              setSpeechCharIndex(null);
              window.dispatchEvent(
                new CustomEvent("voxtrad:audio-playback-start", {
                  detail: { sourceId: playerInstanceId },
                })
              );
              const dur = ev.target.getDuration?.() || 0;
              if (dur > 0) setVideoDuration(dur);

              if (
                audioEl &&
                latest.isDubbedActive &&
                latest.activeTrack?.audioUrl
              ) {
                const ytRate = ev.target.getPlaybackRate?.() || 1;
                if (audioEl.playbackRate !== ytRate) {
                  audioEl.playbackRate = ytRate;
                }
                if (!audioEl.duration || nowTime < audioEl.duration) {
                  audioEl.currentTime = nowTime;
                  audioEl.play().catch(() => {});
                }
              } else {
                audioEl?.pause();
              }
            } else if (
              ev.data === pausedState ||
              ev.data === bufferingState ||
              ev.data === endedState
            ) {
              setIsPlaying(false);
              audioEl?.pause();
            }
          },
        },
      });
    });

    return () => {
      cancelled = true;
      ytPlayerRef.current?.destroy();
      ytPlayerRef.current = null;
    };
  }, [usesYouTubeApi, youtubeVideoId, playerInstanceId]);

  // High-frequency (60ms) YouTube sync loop for crisp word highlighting & tight audio alignment
  useEffect(() => {
    if (!usesYouTubeApi || !ytReady || !isPlaying) return;
    const interval = window.setInterval(() => {
      const yt = ytPlayerRef.current;
      if (!yt) return;
      const latest = latestSyncRef.current;
      enforceYouTubeAudioState(yt, latest.isDubbedActive);

      try {
        const ytTime = yt.getCurrentTime();
        if (Number.isFinite(ytTime)) {
          setCurrentTime(ytTime);
          const audioEl = dubAudioRef.current;
          if (
            audioEl &&
            latest.isDubbedActive &&
            latest.activeTrack?.audioUrl &&
            audioEl.duration &&
            ytTime < audioEl.duration
          ) {
            const ytRate = yt.getPlaybackRate?.() || 1;
            if (Math.abs(audioEl.playbackRate - ytRate) > 0.02) {
              audioEl.playbackRate = ytRate;
            }
            const drift = Math.abs(audioEl.currentTime - ytTime);
            if (drift > 0.22) {
              audioEl.currentTime = ytTime;
            }
            if (audioEl.paused) {
              audioEl.play().catch(() => {});
            }
          } else if (audioEl && !audioEl.paused) {
            audioEl.pause();
          }
        }
      } catch {
        // ignore transient poll errors
      }
    }, 60);
    return () => window.clearInterval(interval);
  }, [usesYouTubeApi, ytReady, isPlaying]);

  // Smooth 60ms timeline polling for Native <video> (Facebook direct MP4 / local MP4)
  useEffect(() => {
    if (!usesNativeVideo || !isPlaying) return;
    const interval = window.setInterval(() => {
      const videoEl = nativeVideoRef.current;
      if (!videoEl || videoEl.paused) return;
      const latest = latestSyncRef.current;
      enforceNativeVideoAudioState(videoEl, latest.isDubbedActive);
      const t = videoEl.currentTime;
      if (Number.isFinite(t)) {
        setCurrentTime(t);
        const audioEl = dubAudioRef.current;
        if (
          audioEl &&
          latest.isDubbedActive &&
          latest.activeTrack?.audioUrl &&
          audioEl.duration &&
          t < audioEl.duration
        ) {
          if (Math.abs(audioEl.playbackRate - videoEl.playbackRate) > 0.02) {
            audioEl.playbackRate = videoEl.playbackRate;
          }
          if (Math.abs(audioEl.currentTime - t) > 0.22) {
            audioEl.currentTime = t;
          }
          if (audioEl.paused) {
            audioEl.play().catch(() => {});
          }
        } else if (audioEl && !audioEl.paused) {
          audioEl.pause();
        }
      }
    }, 60);
    return () => window.clearInterval(interval);
  }, [usesNativeVideo, isPlaying]);

  // 60fps animation frame tracking for Facebook IFrame + Dubbed WAV audio
  useEffect(() => {
    if (!usesFacebookIframe || !isPlaying) return;
    let rafId = 0;
    const tick = () => {
      const audioEl = dubAudioRef.current;
      if (audioEl && !audioEl.paused) {
        setCurrentTime(audioEl.currentTime);
        rafId = window.requestAnimationFrame(tick);
      }
    };
    rafId = window.requestAnimationFrame(tick);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [usesFacebookIframe, isPlaying]);

  // Fallback timer for browser speechSynthesis when onboundary isn't supported on some voices
  useEffect(() => {
    if (!isBrowserSpeaking) return;
    const startMs = performance.now();
    const baseSec = currentTime;
    const interval = window.setInterval(() => {
      const elapsedSec = (performance.now() - startMs) / 1000;
      setCurrentTime(baseSec + elapsedSec);
    }, 80);
    return () => window.clearInterval(interval);
  }, [isBrowserSpeaking]);

  // Sync handlers for Native <video>
  const syncDubToNativeVideo = (playAfterSync: boolean) => {
    const videoEl = nativeVideoRef.current;
    const audioEl = dubAudioRef.current;
    const latest = latestSyncRef.current;
    enforceNativeVideoAudioState(videoEl, latest.isDubbedActive);

    if (
      !videoEl ||
      !audioEl ||
      !latest.isDubbedActive ||
      !latest.activeTrack?.audioUrl
    ) {
      audioEl?.pause();
      return;
    }

    const targetTime = videoEl.currentTime;
    if (!audioEl.duration || targetTime < audioEl.duration) {
      if (Math.abs(audioEl.currentTime - targetTime) > 0.2) {
        audioEl.currentTime = targetTime;
      }
      audioEl.playbackRate = videoEl.playbackRate || 1;
      if (playAfterSync) {
        window.dispatchEvent(
          new CustomEvent("voxtrad:audio-playback-start", {
            detail: { sourceId: playerInstanceId },
          })
        );
        audioEl.play().catch(() => {});
      }
    } else {
      audioEl.pause();
    }
  };

  const handleSeekToSec = (targetSec: number) => {
    const safeSec = Math.max(0, targetSec);
    setCurrentTime(safeSec);
    setSpeechCharIndex(null);

    if (usesNativeVideo && nativeVideoRef.current) {
      nativeVideoRef.current.currentTime = safeSec;
      if (dubAudioRef.current) {
        if (!dubAudioRef.current.duration || safeSec < dubAudioRef.current.duration) {
          dubAudioRef.current.currentTime = safeSec;
        }
      }
      return;
    }

    if (usesYouTubeApi && ytPlayerRef.current && ytReady) {
      ytPlayerRef.current.seekTo(safeSec, true);
      if (dubAudioRef.current) {
        if (!dubAudioRef.current.duration || safeSec < dubAudioRef.current.duration) {
          dubAudioRef.current.currentTime = safeSec;
        }
      }
      return;
    }

    if (dubAudioRef.current) {
      if (!dubAudioRef.current.duration || safeSec < dubAudioRef.current.duration) {
        dubAudioRef.current.currentTime = safeSec;
      }
    }
  };

  const handleToggleSyncedTransport = () => {
    if (usesNativeVideo && nativeVideoRef.current) {
      const v = nativeVideoRef.current;
      enforceNativeVideoAudioState(v, latestSyncRef.current.isDubbedActive);
      if (v.paused) {
        if (typeof window !== "undefined" && "speechSynthesis" in window) {
          window.speechSynthesis.cancel();
        }
        setIsBrowserSpeaking(false);
        setSpeechCharIndex(null);
        window.dispatchEvent(
          new CustomEvent("voxtrad:audio-playback-start", {
            detail: { sourceId: playerInstanceId },
          })
        );
        v.play().catch(() => {});
      } else {
        v.pause();
      }
      return;
    }

    if (usesYouTubeApi && ytPlayerRef.current && ytReady) {
      const yt = ytPlayerRef.current;
      enforceYouTubeAudioState(yt, latestSyncRef.current.isDubbedActive);
      if (isPlaying) {
        yt.pauseVideo();
        dubAudioRef.current?.pause();
        setIsPlaying(false);
      } else {
        if (typeof window !== "undefined" && "speechSynthesis" in window) {
          window.speechSynthesis.cancel();
        }
        setIsBrowserSpeaking(false);
        setSpeechCharIndex(null);
        window.dispatchEvent(
          new CustomEvent("voxtrad:audio-playback-start", {
            detail: { sourceId: playerInstanceId },
          })
        );
        yt.playVideo();
        setIsPlaying(true);
      }
      return;
    }

    // Facebook iframe transport controls dubbed WAV audio + word-synchronized subtitles
    const audioEl = dubAudioRef.current;
    if (audioEl && activeTrack?.audioUrl) {
      if (audioEl.paused) {
        window.dispatchEvent(
          new CustomEvent("voxtrad:audio-playback-start", {
            detail: { sourceId: playerInstanceId },
          })
        );
        audioEl.play().catch(() => {});
        setIsPlaying(true);
      } else {
        audioEl.pause();
        setIsPlaying(false);
      }
    } else if (
      activeTrack?.translatedText &&
      typeof window !== "undefined" &&
      "speechSynthesis" in window
    ) {
      const synth = window.speechSynthesis;
      if (isBrowserSpeaking) {
        synth.cancel();
        setIsBrowserSpeaking(false);
        setSpeechCharIndex(null);
      } else {
        window.dispatchEvent(
          new CustomEvent("voxtrad:audio-playback-start", {
            detail: { sourceId: playerInstanceId },
          })
        );
        synth.cancel();
        const spokenScript = activeCues.length
          ? activeCues.map((c) => c.text).join(" ")
          : activeTrack.translatedText;
        const u = new SpeechSynthesisUtterance(spokenScript);
        u.lang = activeTrack.targetLangCode;
        u.onboundary = (event) => {
          if (typeof event.charIndex === "number") {
            setSpeechCharIndex(event.charIndex);
          }
        };
        u.onend = () => {
          setIsBrowserSpeaking(false);
          setSpeechCharIndex(null);
        };
        u.onerror = () => {
          setIsBrowserSpeaking(false);
          setSpeechCharIndex(null);
        };
        setCurrentTime(0);
        setSpeechCharIndex(0);
        setIsBrowserSpeaking(true);
        synth.speak(u);
      }
    }
  };

  const handleRestartSynced = () => {
    handleSeekToSec(0);
  };

  const displayCue = activeCueState.cue;

  return (
    <section
      aria-label="Lecteur vidéo multilingue synchronisé"
      className="mb-6 overflow-hidden rounded-2xl border border-slate-200/90 bg-white shadow-[0_2px_10px_rgba(37,99,235,0.05)]"
    >
      {/* Top Language Switcher Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200/80 bg-gradient-to-r from-slate-50 via-blue-50/35 to-white px-4 py-3">
        <div className="min-w-0 flex items-center gap-2.5">
          <Languages
            className="h-4 w-4 shrink-0 text-blue-600"
            aria-hidden="true"
          />
          <div className="min-w-0">
            <h2 className="font-display text-sm font-semibold text-slate-800 truncate">
              {title || "Lecteur Vidéo Multilingue"}
            </h2>
            <p className="text-xs text-slate-500">
              {isDubbedActive
                ? `Lecture synchronisée en ${activeTrack?.targetLangLabel} · Voix originale coupée (muet)`
                : `Langue originale active (${detectedSourceLang || "Vidéo source"})`}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span
            data-testid="original-audio-state"
            className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium whitespace-nowrap ${
              isDubbedActive
                ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                : "border-slate-200 bg-white text-slate-700"
            }`}
          >
            {isDubbedActive ? (
              <>
                <VolumeX
                  className="h-3.5 w-3.5 text-emerald-700"
                  aria-hidden="true"
                />
                <span>Son original coupé (0%)</span>
              </>
            ) : (
              <>
                <Volume2
                  className="h-3.5 w-3.5 text-slate-600"
                  aria-hidden="true"
                />
                <span>Son original actif</span>
              </>
            )}
          </span>

          <button
            type="button"
            aria-pressed={showSubtitles}
            onClick={() => setShowSubtitles((v) => !v)}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
              showSubtitles
                ? "border-blue-200 bg-blue-50 text-blue-800"
                : "border-slate-200 bg-white text-slate-600 hover:bg-slate-100"
            }`}
          >
            <Subtitles className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Sous-titres</span>
          </button>
        </div>
      </div>

      {/* Audio Track Selector Bar */}
      <div
        role="group"
        aria-label="Choisir la langue audio de la vidéo"
        className="flex flex-wrap items-center gap-2 border-b border-slate-100 bg-white px-4 py-2.5"
      >
        <span className="text-xs font-medium text-slate-500 mr-1">
          Langue de lecture :
        </span>

        <button
          type="button"
          aria-pressed={selectedWatchLang === "original"}
          onClick={() => onChangeWatchLang("original")}
          className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
            selectedWatchLang === "original"
              ? "border-blue-600 bg-blue-600 text-white shadow-xs"
              : "border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100"
          }`}
        >
          Langue originale
          {detectedSourceLang ? ` (${detectedSourceLang})` : ""}
        </button>

        {tracks.map((track) => {
          const isActive = selectedWatchLang === track.targetLangCode;
          return (
            <button
              key={track.targetLangCode}
              type="button"
              aria-pressed={isActive}
              onClick={() => onChangeWatchLang(track.targetLangCode)}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                isActive
                  ? "border-blue-600 bg-blue-600 text-white shadow-xs"
                  : "border-slate-200 bg-white text-slate-700 hover:border-blue-300 hover:bg-blue-50"
              }`}
            >
              <span>{track.targetLangLabel}</span>
              <span
                className={`font-mono text-[10px] ${
                  isActive ? "text-blue-100" : "text-slate-400"
                }`}
              >
                {track.audioUrl ? "Audio" : "Sous-titres"}
              </span>
            </button>
          );
        })}

        {tracks.length === 0 && (
          <span className="text-xs text-slate-400">
            Sélectionnez vos langues et cliquez sur « Traduire » dans le panneau
            ci-dessus pour activer le doublage en direct.
          </span>
        )}
      </div>

      {/* Hidden Synchronized Dubbed Audio Track */}
      <audio
        ref={dubAudioRef}
        src={activeTrack?.audioUrl || undefined}
        onTimeUpdate={(e) => {
          if (usesFacebookIframe) {
            setCurrentTime(e.currentTarget.currentTime);
          }
        }}
        onLoadedMetadata={(e) => {
          if (e.currentTarget.duration > 0) {
            setDubAudioDuration(e.currentTarget.duration);
            if (!videoDuration) {
              setVideoDuration(e.currentTarget.duration);
            }
          }
        }}
        onEnded={() => {
          if (usesFacebookIframe) {
            setIsPlaying(false);
          }
        }}
        className="hidden"
      />

      {/* 16:9 Responsive Video Viewport (Light Studio Framing — Zero Black) */}
      <div className="relative aspect-video max-h-[500px] w-full border-y border-slate-200/70 bg-gradient-to-b from-slate-50 to-blue-50/40">
        {usesYouTubeApi && !ytReady && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2.5 px-4 text-center text-slate-500"
          >
            <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-blue-200/80 bg-white/90 text-blue-600 shadow-xs">
              <Play className="h-5 w-5" />
            </div>
            <p className="text-xs font-medium text-slate-600">
              Initialisation du lecteur YouTube…
            </p>
          </div>
        )}
        {usesNativeVideo && nativeVideoUrl ? (
          <video
            ref={nativeVideoRef}
            src={nativeVideoUrl}
            controls
            playsInline
            muted={isDubbedActive}
            onLoadedMetadata={(e) => {
              enforceNativeVideoAudioState(
                e.currentTarget,
                latestSyncRef.current.isDubbedActive
              );
              if (e.currentTarget.duration > 0) {
                setVideoDuration(e.currentTarget.duration);
              }
            }}
            onVolumeChange={(e) => {
              enforceNativeVideoAudioState(
                e.currentTarget,
                latestSyncRef.current.isDubbedActive
              );
            }}
            onPlay={() => {
              setIsPlaying(true);
              if (typeof window !== "undefined" && "speechSynthesis" in window) {
                window.speechSynthesis.cancel();
              }
              setIsBrowserSpeaking(false);
              setSpeechCharIndex(null);
              window.dispatchEvent(
                new CustomEvent("voxtrad:audio-playback-start", {
                  detail: { sourceId: playerInstanceId },
                })
              );
              syncDubToNativeVideo(true);
            }}
            onPause={() => {
              setIsPlaying(false);
              dubAudioRef.current?.pause();
            }}
            onSeeking={() => syncDubToNativeVideo(false)}
            onTimeUpdate={(e) => {
              const t = e.currentTarget.currentTime;
              setCurrentTime(t);
              const latest = latestSyncRef.current;
              const audioEl = dubAudioRef.current;
              if (
                audioEl &&
                latest.isDubbedActive &&
                latest.activeTrack?.audioUrl &&
                !e.currentTarget.paused &&
                audioEl.duration &&
                t < audioEl.duration
              ) {
                if (Math.abs(audioEl.currentTime - t) > 0.22) {
                  audioEl.currentTime = t;
                }
              }
            }}
            onRateChange={(e) => {
              if (dubAudioRef.current) {
                dubAudioRef.current.playbackRate = e.currentTarget.playbackRate;
              }
            }}
            className="relative z-10 h-full w-full object-contain"
          />
        ) : usesYouTubeApi ? (
          <div
            ref={ytContainerRef}
            className="relative z-10 h-full w-full"
            aria-label={`Lecteur YouTube : ${title}`}
          />
        ) : usesFacebookIframe && effectiveFacebookEmbedUrl ? (
          <iframe
            key={`${effectiveFacebookEmbedUrl}`}
            src={effectiveFacebookEmbedUrl}
            title={`Lecteur vidéo Facebook : ${title}`}
            className="relative z-10 h-full w-full border-0"
            allow="autoplay; clipboard-write; encrypted-media; picture-in-picture; web-share"
            allowFullScreen
          />
        ) : null}
      </div>

      {/* Luminous Synchronized Transport & Live Word-by-Word Subtitle Bar */}
      <div className="border-t border-slate-200/80 bg-gradient-to-b from-slate-50/90 to-white px-4 py-3.5 text-slate-800">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleToggleSyncedTransport}
              className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3.5 py-1.5 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-blue-700 whitespace-nowrap"
            >
              {isPlaying || isBrowserSpeaking ? (
                <>
                  <Pause className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Pause</span>
                </>
              ) : (
                <>
                  <Play className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>
                    {isDubbedActive
                      ? `Lire en ${activeTrack?.targetLangLabel}`
                      : "Lire la vidéo"}
                  </span>
                </>
              )}
            </button>

            <button
              type="button"
              onClick={handleRestartSynced}
              aria-label="Recommencer la lecture au début"
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-100"
            >
              <RotateCcw className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
              <span>00:00</span>
            </button>

            <span
              data-testid="video-sync-clock"
              className="font-mono text-xs tabular-nums text-slate-600"
            >
              {formatAudioDuration(currentTime)}
              {effectiveDuration > 0
                ? ` / ${formatAudioDuration(effectiveDuration)}`
                : ""}
            </span>
          </div>

          {usesFacebookIframe && isDubbedActive && (
            <span className="text-xs font-medium text-emerald-700">
              Lecteur Facebook mis en sourdine automatiquement pour la piste
              traduite.
            </span>
          )}
        </div>

        {showSubtitles && activeCues.length > 0 && (
          <div className="mt-3 space-y-2">
            {/* Active word-by-word karaoke subtitle strip */}
            <div
              data-testid="synced-subtitle-bar"
              aria-live="polite"
              className="rounded-xl border border-blue-100 bg-blue-50/60 px-4 py-3 text-center"
            >
              {displayCue ? (
                <p className="flex flex-wrap items-center justify-center gap-x-1.5 gap-y-1 text-base font-medium leading-relaxed">
                  {displayCue.words.map((w, idx) => {
                    const isCurrentWord =
                      !activeCueState.isInSilence &&
                      idx === activeCueState.activeWordIndex;
                    const isSpokenPast =
                      !activeCueState.isInSilence &&
                      activeCueState.activeWordIndex >= 0 &&
                      idx < activeCueState.activeWordIndex;
                    return (
                      <button
                        key={`${activeCueState.activeCueIndex}-${idx}-${w.charStart}`}
                        type="button"
                        onClick={() => handleSeekToSec(w.startSec)}
                        data-testid={
                          isCurrentWord
                            ? "active-spoken-word"
                            : "synced-subtitle-word"
                        }
                        aria-current={isCurrentWord ? "true" : undefined}
                        className={`rounded-md px-1.5 py-0.5 transition-colors cursor-pointer ${
                          isCurrentWord
                            ? "bg-blue-600 text-white font-semibold shadow-xs"
                            : isSpokenPast
                              ? "text-slate-400 hover:text-slate-700"
                              : "text-slate-800 hover:bg-blue-100/80"
                        }`}
                      >
                        {w.word}
                      </button>
                    );
                  })}
                </p>
              ) : null}
            </div>

            {/* Clickable timestamped phrase timeline */}
            {activeCues.length > 1 && (
              <div
                data-testid="synced-cue-timeline"
                className="max-h-32 overflow-y-auto rounded-xl border border-slate-200/90 bg-white p-1.5 space-y-1"
              >
                {activeCues.map((cue, idx) => {
                  const isActiveCue = idx === activeCueState.activeCueIndex;
                  return (
                    <button
                      key={`${idx}-${cue.startSec}`}
                      type="button"
                      data-active-cue={isActiveCue ? "true" : "false"}
                      onClick={() => handleSeekToSec(cue.startSec)}
                      className={`flex w-full items-baseline gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors ${
                        isActiveCue
                          ? "bg-blue-50 text-blue-950 border border-blue-200 font-medium"
                          : "text-slate-600 hover:bg-slate-50 hover:text-slate-900 border border-transparent"
                      }`}
                    >
                      <span className="font-mono text-[11px] tabular-nums text-blue-600 shrink-0">
                        {formatAudioDuration(cue.startSec)}
                      </span>
                      <span className="truncate">{cue.text}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
};
