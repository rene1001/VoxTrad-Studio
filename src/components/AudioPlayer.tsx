import React, { useEffect, useId, useRef, useState } from "react";
import {
  Download,
  FileText,
  Pause,
  Play,
  Square,
  Subtitles,
  Volume2,
} from "lucide-react";
import { formatAudioDuration } from "../utils/audio";
import { trackAnalyticsEvent } from "../utils/analytics";

interface AudioPlayerProps {
  audioUrl: string | null;
  isStreaming?: boolean;
  label?: string;
  onDownloadWav?: () => void;
  onDownloadTxt?: () => void;
  onDownloadSrt?: () => void;
  hasTextExport?: boolean;
  fallbackText?: string;
  fallbackLangCode?: string;
}

const SPEED_OPTIONS = [0.85, 1, 1.15, 1.25] as const;

export const AudioPlayer: React.FC<AudioPlayerProps> = ({
  audioUrl,
  isStreaming = false,
  label = "Voix off prête",
  onDownloadWav,
  onDownloadTxt,
  onDownloadSrt,
  hasTextExport = true,
  fallbackText,
  fallbackLangCode,
}) => {
  const playerInstanceId = useId();
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isSpeakingFallback, setIsSpeakingFallback] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [playbackRate, setPlaybackRate] = useState<number>(1);

  const canUseBrowserSpeech =
    typeof window !== "undefined" &&
    "speechSynthesis" in window &&
    Boolean(fallbackText?.trim());

  useEffect(() => {
    setIsPlaying(false);
    setIsSpeakingFallback(false);
    setCurrentTime(0);
    setDuration(0);
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.currentTime = 0;
      audioRef.current.playbackRate = playbackRate;
    }
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      window.speechSynthesis.cancel();
    }
  }, [audioUrl]);

  useEffect(() => {
    const handleOtherAudioStarted = (ev: Event) => {
      const custom = ev as CustomEvent<{ sourceId?: string }>;
      if (custom.detail?.sourceId === playerInstanceId) return;
      if (audioRef.current && !audioRef.current.paused) {
        audioRef.current.pause();
      }
      setIsPlaying(false);
      if (typeof window !== "undefined" && "speechSynthesis" in window) {
        window.speechSynthesis.cancel();
      }
      setIsSpeakingFallback(false);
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
  }, [playerInstanceId]);

  useEffect(() => {
    return () => {
      if (typeof window !== "undefined" && "speechSynthesis" in window) {
        window.speechSynthesis.cancel();
      }
      setIsSpeakingFallback(false);
    };
  }, [fallbackText]);

  const toggleFallbackSpeech = () => {
    if (!canUseBrowserSpeech || !fallbackText?.trim()) return;
    const synth = window.speechSynthesis;
    if (isSpeakingFallback) {
      synth.cancel();
      setIsSpeakingFallback(false);
      return;
    }
    audioRef.current?.pause();
    setIsPlaying(false);
    window.dispatchEvent(
      new CustomEvent("voxtrad:audio-playback-start", {
        detail: { sourceId: playerInstanceId },
      })
    );
    synth.cancel();
    const utterance = new SpeechSynthesisUtterance(fallbackText.trim());
    if (fallbackLangCode) {
      utterance.lang = fallbackLangCode;
    }
    utterance.rate = playbackRate;
    utterance.onend = () => setIsSpeakingFallback(false);
    utterance.onerror = () => setIsSpeakingFallback(false);
    setIsSpeakingFallback(true);
    synth.speak(utterance);
  };

  const togglePlay = async () => {
    const el = audioRef.current;
    if (!el || !audioUrl) return;
    if (isPlaying) {
      el.pause();
      setIsPlaying(false);
    } else {
      try {
        if (typeof window !== "undefined" && "speechSynthesis" in window) {
          window.speechSynthesis.cancel();
        }
        setIsSpeakingFallback(false);
        window.dispatchEvent(
          new CustomEvent("voxtrad:audio-playback-start", {
            detail: { sourceId: playerInstanceId },
          })
        );
        el.playbackRate = playbackRate;
        await el.play();
        setIsPlaying(true);
      } catch {
        setIsPlaying(false);
      }
    }
  };

  const handleSeek = (e: React.ChangeEvent<HTMLInputElement>) => {
    const nextTime = Number(e.target.value);
    setCurrentTime(nextTime);
    if (audioRef.current) {
      audioRef.current.currentTime = nextTime;
    }
  };

  const cycleSpeed = () => {
    const idx = SPEED_OPTIONS.indexOf(
      playbackRate as (typeof SPEED_OPTIONS)[number]
    );
    const next = SPEED_OPTIONS[(idx + 1) % SPEED_OPTIONS.length];
    setPlaybackRate(next);
    if (audioRef.current) {
      audioRef.current.playbackRate = next;
    }
  };

  const progressPct =
    duration > 0 ? Math.min(100, (currentTime / duration) * 100) : 0;

  return (
    <div className="border-t border-slate-200 pt-4">
      {audioUrl && (
        <audio
          ref={audioRef}
          src={audioUrl}
          preload="metadata"
          onLoadedMetadata={(e) => {
            const d = e.currentTarget.duration;
            if (Number.isFinite(d)) setDuration(d);
          }}
          onTimeUpdate={(e) => {
            setCurrentTime(e.currentTarget.currentTime);
          }}
          onEnded={() => {
            setIsPlaying(false);
            setCurrentTime(0);
          }}
        />
      )}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0 flex-1">
          <button
            type="button"
            onClick={togglePlay}
            disabled={!audioUrl || isStreaming}
            aria-label={isPlaying ? "Mettre en pause" : "Lire la voix off"}
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-blue-600 text-white transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-slate-300 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600"
          >
            {isPlaying ? (
              <Pause className="h-4 w-4" aria-hidden="true" />
            ) : (
              <Play className="h-4 w-4 translate-x-0.5" aria-hidden="true" />
            )}
          </button>

          <div className="min-w-0 flex-1">
            <div className="flex items-center justify-between gap-2 text-xs text-slate-600 mb-1.5">
              <span className="font-medium text-slate-800 truncate flex items-center gap-1.5">
                <Volume2 className="h-3.5 w-3.5 text-blue-600 shrink-0" aria-hidden="true" />
                {isStreaming ? "Streaming audio en direct…" : label}
              </span>
              <span className="font-mono tabular-nums text-slate-500 shrink-0">
                {formatAudioDuration(currentTime)} / {formatAudioDuration(duration)}
              </span>
            </div>

            <div className="relative flex items-center">
              <input
                type="range"
                min={0}
                max={duration > 0 ? duration : 1}
                step={0.05}
                value={currentTime}
                disabled={!audioUrl || isStreaming}
                onChange={handleSeek}
                aria-label="Position de lecture audio"
                className="h-1.5 w-full cursor-pointer appearance-none rounded-full bg-slate-200 accent-blue-600 disabled:cursor-not-allowed"
                style={{
                  background: `linear-gradient(to right, #2563eb ${progressPct}%, #e2e8f0 ${progressPct}%)`,
                }}
              />
            </div>
          </div>
        </div>

        <button
          type="button"
          onClick={cycleSpeed}
          disabled={!audioUrl || isStreaming}
          aria-label={`Vitesse de lecture actuelle ${playbackRate}x`}
          className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 font-mono text-xs font-medium text-slate-700 tabular-nums transition-colors hover:bg-slate-100 disabled:opacity-50 whitespace-nowrap shrink-0"
        >
          {playbackRate.toFixed(2).replace(/\.00$/, ".0")}x
        </button>
      </div>

      {/* Download controls */}
      <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-slate-200 pt-3">
        <span className="text-xs font-medium text-slate-500 mr-1">
          Télécharger :
        </span>

        {onDownloadWav && (
          <button
            type="button"
            onClick={() => {
              trackAnalyticsEvent("export_download", { format: "wav" });
              onDownloadWav();
            }}
            disabled={!audioUrl || isStreaming}
            className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-indigo-700 disabled:cursor-not-allowed disabled:bg-slate-300 whitespace-nowrap shrink-0"
          >
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Audio (.wav)</span>
          </button>
        )}

        {hasTextExport && onDownloadTxt && (
          <button
            type="button"
            onClick={() => {
              trackAnalyticsEvent("export_download", { format: "txt" });
              onDownloadTxt();
            }}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-100 whitespace-nowrap shrink-0"
          >
            <FileText className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Texte (.txt)</span>
          </button>
        )}

        {hasTextExport && onDownloadSrt && (
          <button
            type="button"
            onClick={() => {
              trackAnalyticsEvent("export_download", { format: "srt" });
              onDownloadSrt();
            }}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-100 whitespace-nowrap shrink-0"
          >
            <Subtitles className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Sous-titres (.srt)</span>
          </button>
        )}

        {!audioUrl && !isStreaming && canUseBrowserSpeech && (
          <button
            type="button"
            onClick={toggleFallbackSpeech}
            className="inline-flex items-center gap-1.5 rounded-lg border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs font-medium text-amber-900 transition-colors hover:bg-amber-100 whitespace-nowrap shrink-0"
          >
            {isSpeakingFallback ? (
              <>
                <Square className="h-3 w-3" aria-hidden="true" />
                <span>Arrêter l&apos;écoute</span>
              </>
            ) : (
              <>
                <Volume2 className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Écoute navigateur</span>
              </>
            )}
          </button>
        )}
      </div>
    </div>
  );
};
