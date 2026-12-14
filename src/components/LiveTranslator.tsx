import React, { useEffect, useRef, useState } from "react";
import {
  Mic,
  MicOff,
  RotateCcw,
  Volume2,
  VolumeX,
} from "lucide-react";
import {
  base64ToUint8Array,
  computeRmsLevel,
  downsampleFloat32,
  encodeWavFromPcm16,
  float32ToInt16Pcm,
  formatAudioDuration,
  int16PcmToBase64,
  pcm16BytesToFloat32,
} from "../utils/audio";
import { downloadTextFile, triggerUrlDownload } from "../utils/download";
import {
  countWords,
  estimateSpeechDurationSeconds,
  generateSrtExport,
  generateTxtExport,
  slugifyFilename,
} from "../utils/exportFormats";
import { TranslationHistoryItem } from "../utils/history";
import { getLanguageLabel, SUPPORTED_LANGUAGES } from "../utils/languages";
import { AudioPlayer } from "./AudioPlayer";

interface LiveTranslatorProps {
  targetLang: string;
  onChangeTargetLang: (code: string) => void;
  onSaveToHistory: (item: TranslationHistoryItem) => void;
}

type ConnectionState = "idle" | "connecting" | "live" | "error";

export const LiveTranslator: React.FC<LiveTranslatorProps> = ({
  targetLang,
  onChangeTargetLang,
  onSaveToHistory,
}) => {
  const [connectionState, setConnectionState] =
    useState<ConnectionState>("idle");
  const [echoTargetLanguage, setEchoTargetLanguage] = useState(false);
  const [muteOutputAudio, setMuteOutputAudio] = useState(false);
  const [micLevel, setMicLevel] = useState(0);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);

  const [sourceTranscript, setSourceTranscript] = useState("");
  const [translatedTranscript, setTranslatedTranscript] = useState("");
  const [recordedAudioUrl, setRecordedAudioUrl] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const inputAudioCtxRef = useRef<AudioContext | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const outputAudioCtxRef = useRef<AudioContext | null>(null);
  const nextStartTimeRef = useRef<number>(0);
  const activeSourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const recordedPcmChunksRef = useRef<Uint8Array[]>([]);
  const muteOutputRef = useRef(muteOutputAudio);
  const timerRef = useRef<number | null>(null);
  const sourceTranscriptRef = useRef("");
  const translatedTranscriptRef = useRef("");
  const connectionStateRef = useRef<ConnectionState>("idle");

  useEffect(() => {
    connectionStateRef.current = connectionState;
  }, [connectionState]);

  useEffect(() => {
    muteOutputRef.current = muteOutputAudio;
  }, [muteOutputAudio]);

  useEffect(() => {
    sourceTranscriptRef.current = sourceTranscript;
  }, [sourceTranscript]);

  useEffect(() => {
    translatedTranscriptRef.current = translatedTranscript;
  }, [translatedTranscript]);

  const stopLiveSession = (saveResult = true) => {
    if (timerRef.current) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }

    for (const src of activeSourcesRef.current) {
      try {
        src.stop();
      } catch {
        // ignore already stopped
      }
    }
    activeSourcesRef.current.clear();

    if (processorRef.current) {
      processorRef.current.disconnect();
      processorRef.current.onaudioprocess = null;
      processorRef.current = null;
    }

    if (mediaStreamRef.current) {
      for (const track of mediaStreamRef.current.getTracks()) {
        track.stop();
      }
      mediaStreamRef.current = null;
    }

    if (inputAudioCtxRef.current) {
      inputAudioCtxRef.current.close().catch(() => {});
      inputAudioCtxRef.current = null;
    }

    if (outputAudioCtxRef.current) {
      outputAudioCtxRef.current.close().catch(() => {});
      outputAudioCtxRef.current = null;
    }

    if (wsRef.current) {
      try {
        wsRef.current.close();
      } catch {
        // ignore close
      }
      wsRef.current = null;
    }

    setMicLevel(0);
    setConnectionState((prev) => (prev === "error" ? "error" : "idle"));

    // Assemble recorded 24kHz PCM chunks into downloadable WAV
    let builtAudioUrl: string | undefined;
    if (recordedPcmChunksRef.current.length > 0) {
      const wavBytes = encodeWavFromPcm16(
        recordedPcmChunksRef.current,
        24000,
        1
      );
      const wavCopy = new Uint8Array(wavBytes.byteLength);
      wavCopy.set(wavBytes);
      const blob = new Blob([wavCopy], { type: "audio/wav" });
      builtAudioUrl = URL.createObjectURL(blob);
      setRecordedAudioUrl(builtAudioUrl);
    }

    if (
      saveResult &&
      (translatedTranscriptRef.current.trim() ||
        sourceTranscriptRef.current.trim())
    ) {
      const textOut =
        translatedTranscriptRef.current.trim() ||
        sourceTranscriptRef.current.trim();
      onSaveToHistory({
        id: `live-${Date.now()}`,
        mode: "live",
        sourceText:
          sourceTranscriptRef.current.trim() || "(Audio capturé en direct)",
        translatedText: textOut,
        sourceLangLabel: "Voix en direct",
        targetLangCode: targetLang,
        targetLangLabel: getLanguageLabel(targetLang),
        voiceName: "Simultanée",
        styleLabel: "Traduction simultanée",
        createdAt: new Date().toISOString(),
        wordCount: countWords(textOut),
        durationSeconds:
          elapsedSeconds > 0
            ? elapsedSeconds
            : estimateSpeechDurationSeconds(textOut),
        audioUrl: builtAudioUrl,
      });
    }
  };

  useEffect(() => {
    return () => {
      stopLiveSession(false);
    };
  }, []);

  const startLiveSession = async () => {
    setErrorMessage(null);
    setRecordedAudioUrl(null);
    recordedPcmChunksRef.current = [];
    setConnectionState("connecting");

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setConnectionState("error");
      setErrorMessage(
        "La capture microphone n'est pas prise en charge dans ce navigateur."
      );
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      mediaStreamRef.current = stream;

      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext })
          .webkitAudioContext;

      // 16kHz input capture context (with software downsampling fallback if OS enforces 48kHz)
      const inputCtx = new AudioCtx({ sampleRate: 16000 });
      inputAudioCtxRef.current = inputCtx;
      if (inputCtx.state === "suspended") {
        await inputCtx.resume();
      }

      // 24kHz output playback context
      const outputCtx = new AudioCtx({ sampleRate: 24000 });
      outputAudioCtxRef.current = outputCtx;
      if (outputCtx.state === "suspended") {
        await outputCtx.resume();
      }
      nextStartTimeRef.current = outputCtx.currentTime;

      const wsProtocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      const wsUrl = `${wsProtocol}//${window.location.host}/api/live-translate?targetLanguageCode=${encodeURIComponent(
        targetLang
      )}&echoTargetLanguage=${echoTargetLanguage}`;
      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      ws.onopen = () => {
        const source = inputCtx.createMediaStreamSource(stream);
        const processor = inputCtx.createScriptProcessor(4096, 1, 1);
        processorRef.current = processor;

        processor.onaudioprocess = (event) => {
          if (ws.readyState !== WebSocket.OPEN) return;
          const rawFloat = event.inputBuffer.getChannelData(0);
          setMicLevel(computeRmsLevel(rawFloat));
          const downsampled = downsampleFloat32(
            rawFloat,
            inputCtx.sampleRate,
            16000
          );
          const pcm16 = float32ToInt16Pcm(downsampled);
          const base64Audio = int16PcmToBase64(pcm16);
          ws.send(JSON.stringify({ audio: base64Audio }));
        };

        source.connect(processor);
        // Connect to a silent gain node so onaudioprocess fires without mic loopback echo
        const silentGain = inputCtx.createGain();
        silentGain.gain.value = 0;
        processor.connect(silentGain);
        silentGain.connect(inputCtx.destination);
      };

      ws.onmessage = (event) => {
        const msg = JSON.parse(event.data) as {
          type?: string;
          text?: string;
          audio?: string;
          error?: string;
        };

        if (msg.type === "ready") {
          setConnectionState("live");
          setElapsedSeconds(0);
          if (timerRef.current) window.clearInterval(timerRef.current);
          timerRef.current = window.setInterval(() => {
            setElapsedSeconds((s) => s + 1);
          }, 1000);
          return;
        }

        if (msg.type === "inputTranscript" && msg.text) {
          setSourceTranscript((prev) =>
            prev ? `${prev} ${msg.text}`.replace(/\s+/g, " ") : msg.text!
          );
          return;
        }

        if (msg.type === "outputTranscript" && msg.text) {
          setTranslatedTranscript((prev) =>
            prev ? `${prev} ${msg.text}`.replace(/\s+/g, " ") : msg.text!
          );
          return;
        }

        if (msg.type === "audio" && msg.audio) {
          const rawBytes = base64ToUint8Array(msg.audio);
          recordedPcmChunksRef.current.push(rawBytes);

          if (!muteOutputRef.current && outputAudioCtxRef.current) {
            const ctx = outputAudioCtxRef.current;
            const float32 = pcm16BytesToFloat32(rawBytes);
            if (float32.length > 0) {
              const audioBuffer = ctx.createBuffer(1, float32.length, 24000);
              audioBuffer.getChannelData(0).set(float32);
              const sourceNode = ctx.createBufferSource();
              sourceNode.buffer = audioBuffer;
              sourceNode.connect(ctx.destination);

              const startAt = Math.max(ctx.currentTime, nextStartTimeRef.current);
              sourceNode.start(startAt);
              nextStartTimeRef.current = startAt + audioBuffer.duration;
              activeSourcesRef.current.add(sourceNode);
              sourceNode.onended = () => {
                activeSourcesRef.current.delete(sourceNode);
              };
            }
          }
          return;
        }

        if (msg.type === "interrupted") {
          for (const src of activeSourcesRef.current) {
            try {
              src.stop();
            } catch {
              // ignore
            }
          }
          activeSourcesRef.current.clear();
          if (outputAudioCtxRef.current) {
            nextStartTimeRef.current = outputAudioCtxRef.current.currentTime;
          }
          return;
        }

        if (msg.type === "error") {
          setErrorMessage(
            msg.error || "La session de traduction en direct a rencontré une erreur."
          );
          connectionStateRef.current = "error";
          setConnectionState("error");
          stopLiveSession(false);
          return;
        }

        if (msg.type === "closed") {
          if (
            connectionStateRef.current === "live" ||
            connectionStateRef.current === "connecting"
          ) {
            stopLiveSession(true);
          }
        }
      };

      ws.onerror = () => {
        setErrorMessage(
          "Impossible d'établir la connexion temps réel avec le serveur."
        );
        connectionStateRef.current = "error";
        setConnectionState("error");
        stopLiveSession(false);
      };

      ws.onclose = () => {
        if (
          connectionStateRef.current === "live" ||
          connectionStateRef.current === "connecting"
        ) {
          stopLiveSession(true);
        }
      };
    } catch (err) {
      setConnectionState("error");
      const msg = err instanceof Error ? err.message : "";
      if (
        msg.toLowerCase().includes("permission") ||
        msg.toLowerCase().includes("denied") ||
        msg.toLowerCase().includes("notallowed")
      ) {
        setErrorMessage(
          "Accès au microphone refusé. Autorisez le microphone dans votre navigateur pour lancer la traduction en direct."
        );
      } else {
        setErrorMessage(
          msg || "Impossible d'accéder au microphone sur cet appareil."
        );
      }
      stopLiveSession(false);
    }
  };

  const handleResetSession = () => {
    if (connectionState === "live" || connectionState === "connecting") {
      stopLiveSession(false);
    }
    setSourceTranscript("");
    setTranslatedTranscript("");
    setRecordedAudioUrl(null);
    setElapsedSeconds(0);
    setErrorMessage(null);
    recordedPcmChunksRef.current = [];
  };

  const fileSlug = slugifyFilename(
    `live-${targetLang}-${translatedTranscript.slice(0, 20)}`,
    "voxtrad-live"
  );

  const handleDownloadWav = () => {
    if (!recordedAudioUrl) return;
    triggerUrlDownload(recordedAudioUrl, `${fileSlug}.wav`);
  };

  const handleDownloadTxt = () => {
    const contentText = translatedTranscript.trim() || sourceTranscript.trim();
    if (!contentText) return;
    const txt = generateTxtExport({
      sourceText: sourceTranscript || "(Audio en direct)",
      translatedText: contentText,
      sourceLangLabel: "Voix détectée en direct",
      targetLangLabel: getLanguageLabel(targetLang),
      voiceName: "Voix Live",
      styleLabel: "Traduction simultanée",
      createdAt: new Date().toISOString(),
    });
    downloadTextFile(txt, `${fileSlug}.txt`);
  };

  const handleDownloadSrt = () => {
    const contentText = translatedTranscript.trim();
    if (!contentText) return;
    const srt = generateSrtExport(
      contentText,
      elapsedSeconds > 0
        ? elapsedSeconds
        : estimateSpeechDurationSeconds(contentText)
    );
    downloadTextFile(srt, `${fileSlug}.srt`);
  };

  const isRunning =
    connectionState === "live" || connectionState === "connecting";

  return (
    <section aria-label="Traduction audio en temps réel">
      <div className="mb-6 flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-slate-900 sm:text-3xl text-balance">
            Traduction audio en temps réel
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Parlez au microphone : la traduction vocale est diffusée en continu
            pour une écoute fluide et reste téléchargeable en audio WAV et texte.
          </p>
        </div>
        <div className="text-xs text-slate-500 font-mono tabular-nums whitespace-nowrap shrink-0">
          Entrée 16 kHz · Sortie 24 kHz PCM · Enregistrement WAV
        </div>
      </div>

      {errorMessage && (
        <div
          role="alert"
          className="mb-6 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800"
        >
          {errorMessage}
        </div>
      )}

      {/* Control bar */}
      <div className="mb-6 rounded-2xl border border-slate-200/90 bg-white p-5 shadow-[0_1px_3px_rgba(37,99,235,0.04)]">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex flex-wrap items-center gap-4">
            <div className="min-w-[200px]">
              <label
                htmlFor="live-target-lang"
                className="mb-1 block text-xs font-medium text-slate-600"
              >
                Traduire la voix vers
              </label>
              <select
                id="live-target-lang"
                value={targetLang}
                disabled={isRunning}
                onChange={(e) => onChangeTargetLang(e.target.value)}
                className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm font-medium text-slate-800 focus:border-blue-600 focus:bg-white focus:outline-none disabled:opacity-60"
              >
                {SUPPORTED_LANGUAGES.map((lang) => (
                  <option key={lang.code} value={lang.code}>
                    {lang.label} ({lang.nativeName})
                  </option>
                ))}
              </select>
            </div>

            <div className="flex flex-col gap-1.5 pt-4 sm:pt-5">
              <label className="flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={echoTargetLanguage}
                  disabled={isRunning}
                  onChange={(e) => setEchoTargetLanguage(e.target.checked)}
                  className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                />
                <span>Répéter aussi la langue cible si détectée</span>
              </label>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={() => setMuteOutputAudio((v) => !v)}
              aria-pressed={muteOutputAudio}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap shrink-0"
            >
              {muteOutputAudio ? (
                <>
                  <VolumeX className="h-4 w-4 text-slate-500" aria-hidden="true" />
                  <span>Sortie audio coupée</span>
                </>
              ) : (
                <>
                  <Volume2 className="h-4 w-4 text-blue-600" aria-hidden="true" />
                  <span>Écoute en direct active</span>
                </>
              )}
            </button>

            <button
              type="button"
              onClick={handleResetSession}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap shrink-0"
            >
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Réinitialiser</span>
            </button>

            {isRunning ? (
              <button
                type="button"
                onClick={() => stopLiveSession(true)}
                className="inline-flex items-center gap-2 rounded-lg bg-red-600 px-5 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-red-700 whitespace-nowrap shrink-0"
              >
                <MicOff className="h-4 w-4" aria-hidden="true" />
                <span>Arrêter la session</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={startLiveSession}
                className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-5 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-blue-700 whitespace-nowrap shrink-0"
              >
                <Mic className="h-4 w-4" aria-hidden="true" />
                <span>Démarrer la traduction en direct</span>
              </button>
            )}
          </div>
        </div>

        {/* Real-time signal meter */}
        <div className="mt-5 flex items-center gap-4 border-t border-slate-100 pt-4">
          <div className="flex items-center gap-2 text-xs font-medium text-slate-700 whitespace-nowrap shrink-0">
            {connectionState === "live" && (
              <span
                aria-hidden="true"
                className="h-2 w-2 rounded-full bg-emerald-600 animate-pulse"
              />
            )}
            <span>
              {connectionState === "idle" && "Prêt pour la capture vocale"}
              {connectionState === "connecting" &&
                "Connexion au flux de traduction…"}
              {connectionState === "live" && "Traduction vocale en cours"}
              {connectionState === "error" && "Session interrompue"}
            </span>
          </div>

          <div
            aria-label="Niveau sonore du microphone"
            className="h-2 flex-1 overflow-hidden rounded-full bg-slate-100"
          >
            <div
              className="h-full bg-blue-600 transition-transform duration-75 origin-left"
              style={{
                transform: `scaleX(${Math.max(0.02, micLevel)})`,
              }}
            />
          </div>

          <span className="font-mono text-xs tabular-nums text-slate-500 shrink-0">
            {formatAudioDuration(elapsedSeconds)}
          </span>
        </div>
      </div>

      {/* Live Dual Transcript Streams */}
      <div className="mb-6 grid grid-cols-1 gap-6 lg:grid-cols-2 items-stretch">
        <div className="flex flex-col rounded-2xl border border-slate-200/90 bg-white p-5 shadow-[0_1px_3px_rgba(37,99,235,0.04)]">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="font-display text-sm font-semibold text-slate-800">
              Parole détectée (Source)
            </h2>
            <span className="font-mono text-xs tabular-nums text-slate-500">
              {countWords(sourceTranscript)} mots
            </span>
          </div>
          <div className="min-h-[190px] flex-1 rounded-lg border border-slate-100 bg-slate-50 p-4 text-[15px] leading-relaxed text-slate-800 whitespace-pre-wrap">
            {sourceTranscript ? (
              sourceTranscript
            ) : (
              <span className="text-slate-400">
                La transcription de votre voix apparaîtra ici en temps réel…
              </span>
            )}
          </div>
        </div>

        <div className="flex flex-col rounded-2xl border border-slate-200/90 bg-white p-5 shadow-[0_1px_3px_rgba(37,99,235,0.04)]">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="font-display text-sm font-semibold text-slate-800">
              Traduction en direct ({getLanguageLabel(targetLang)})
            </h2>
            <span className="font-mono text-xs tabular-nums text-slate-500">
              {countWords(translatedTranscript)} mots
            </span>
          </div>
          <div className="min-h-[190px] flex-1 rounded-lg border border-slate-100 bg-slate-50 p-4 text-[15px] leading-relaxed text-slate-800 whitespace-pre-wrap">
            {translatedTranscript ? (
              translatedTranscript
            ) : (
              <span className="text-slate-400">
                La traduction vocale et écrite s&apos;affichera ici instantanément…
              </span>
            )}
          </div>
        </div>
      </div>

      {/* Downloadable Session Replay & Exports */}
      <div className="rounded-2xl border border-slate-200/90 bg-white p-5 shadow-[0_1px_3px_rgba(37,99,235,0.04)]">
        <h2 className="mb-3 font-display text-sm font-semibold text-slate-900">
          Réécoute et téléchargement de la session
        </h2>
        <AudioPlayer
          audioUrl={recordedAudioUrl}
          isStreaming={isRunning}
          label={
            recordedAudioUrl
              ? `Enregistrement voix off · ${getLanguageLabel(targetLang)}`
              : "Arrêtez la session pour générer le fichier audio WAV"
          }
          onDownloadWav={handleDownloadWav}
          onDownloadTxt={handleDownloadTxt}
          onDownloadSrt={handleDownloadSrt}
          hasTextExport={Boolean(
            translatedTranscript.trim() || sourceTranscript.trim()
          )}
        />
      </div>
    </section>
  );
};
