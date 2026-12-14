import React, { useEffect, useId, useRef, useState } from "react";
import {
  ArrowLeftRight,
  Check,
  Copy,
  Languages,
  Loader2,
  Upload,
  Volume2,
} from "lucide-react";
import { parseJsonResponse, readApiErrorMessage } from "../utils/api";
import {
  base64ToUint8Array,
  encodeWavFromPcm16,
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
import {
  getLanguageLabel,
  SAMPLE_SCRIPTS,
  SUPPORTED_LANGUAGES,
  VOICE_PERSONAS,
  VOICE_STYLE_PRESETS,
} from "../utils/languages";
import {
  ClonedVoiceProfile,
  makeClonedVoiceSelection,
  resolveVoiceSelection,
} from "../utils/voiceCloning";
import { AudioPlayer } from "./AudioPlayer";

interface TextStudioProps {
  draftSourceText: string;
  onChangeDraftSourceText: (value: string) => void;
  draftTranslatedText: string;
  onChangeDraftTranslatedText: (value: string) => void;
  sourceLang: string;
  onChangeSourceLang: (code: string) => void;
  targetLang: string;
  onChangeTargetLang: (code: string) => void;
  onSaveToHistory: (item: TranslationHistoryItem) => void;
  initialAudioUrl?: string | null;
  clonedVoices: ClonedVoiceProfile[];
  selectedVoice: string;
  onChangeSelectedVoice: (value: string) => void;
  onOpenVoiceClone: () => void;
}

export const TextStudio: React.FC<TextStudioProps> = ({
  draftSourceText,
  onChangeDraftSourceText,
  draftTranslatedText,
  onChangeDraftTranslatedText,
  sourceLang,
  onChangeSourceLang,
  targetLang,
  onChangeTargetLang,
  onSaveToHistory,
  initialAudioUrl = null,
  clonedVoices,
  selectedVoice,
  onChangeSelectedVoice,
  onOpenVoiceClone,
}) => {
  const [stylePresetId, setStylePresetId] = useState<string>(
    VOICE_STYLE_PRESETS[0].id
  );
  const [streamAudioImmediately, setStreamAudioImmediately] = useState(true);
  const [detectedLangLabel, setDetectedLangLabel] = useState<string>("");

  const [isTranslating, setIsTranslating] = useState(false);
  const [isSynthesizing, setIsSynthesizing] = useState(false);
  const [isStreamingPlayback, setIsStreamingPlayback] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [audioUrl, setAudioUrl] = useState<string | null>(initialAudioUrl);
  const [copied, setCopied] = useState(false);

  const streamPlayerId = useId();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const streamAudioCtxRef = useRef<AudioContext | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);

  useEffect(() => {
    setAudioUrl(initialAudioUrl);
  }, [initialAudioUrl]);

  useEffect(() => {
    const handleOtherAudioStarted = (ev: Event) => {
      const custom = ev as CustomEvent<{ sourceId?: string }>;
      if (custom.detail?.sourceId === streamPlayerId) return;
      if (streamAudioCtxRef.current) {
        streamAudioCtxRef.current.close().catch(() => {});
        streamAudioCtxRef.current = null;
      }
      setIsStreamingPlayback(false);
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
      abortControllerRef.current?.abort();
      if (streamAudioCtxRef.current) {
        streamAudioCtxRef.current.close().catch(() => {});
      }
    };
  }, [streamPlayerId]);

  const selectedStyle =
    VOICE_STYLE_PRESETS.find((s) => s.id === stylePresetId) ||
    VOICE_STYLE_PRESETS[0];

  const resolvedVoice = resolveVoiceSelection(
    selectedVoice,
    clonedVoices,
    selectedStyle.promptStyle
  );

  const sourceWordCount = countWords(draftSourceText);
  const translatedWordCount = countWords(draftTranslatedText);
  const estimatedSeconds = estimateSpeechDurationSeconds(
    draftTranslatedText || draftSourceText
  );

  const handleSwapLanguages = () => {
    if (sourceLang === "auto") {
      onChangeSourceLang(targetLang);
      onChangeTargetLang("fr");
    } else {
      const prevSource = sourceLang;
      onChangeSourceLang(targetLang);
      onChangeTargetLang(prevSource);
    }
    if (draftTranslatedText.trim()) {
      const prevTranslated = draftTranslatedText;
      onChangeDraftTranslatedText(draftSourceText);
      onChangeDraftSourceText(prevTranslated);
    }
  };

  const handleImportTextFile = async (
    e: React.ChangeEvent<HTMLInputElement>
  ) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const content = await file.text();
      onChangeDraftSourceText(content.slice(0, 15000));
      setErrorMessage(null);
    } catch {
      setErrorMessage("Impossible de lire le fichier texte sélectionné.");
    } finally {
      e.target.value = "";
    }
  };

  const synthesizeVoiceOver = async (
    textToSpeak: string,
    detectedLang: string
  ) => {
    setIsSynthesizing(true);
    setErrorMessage(null);

    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;

    try {
      const activeVoice = resolveVoiceSelection(
        selectedVoice,
        clonedVoices,
        selectedStyle.promptStyle
      );
      const useStreaming = streamAudioImmediately && !activeVoice.preferVoiceDesign;
      if (useStreaming) {
        setIsStreamingPlayback(true);
        const response = await fetch("/api/tts/stream", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            text: textToSpeak,
            voiceName: activeVoice.voiceName,
            style: activeVoice.style,
            preferVoiceDesign: activeVoice.preferVoiceDesign,
          }),
          signal: controller.signal,
        });

        if (!response.ok) {
          throw new Error(
            await readApiErrorMessage(
              response,
              "Erreur lors de la synthèse vocale."
            )
          );
        }

        const reader = response.body?.getReader();
        if (!reader) {
          throw new Error("Flux audio indisponible.");
        }

        if (streamAudioCtxRef.current) {
          await streamAudioCtxRef.current.close().catch(() => {});
        }
        if (typeof window !== "undefined" && "speechSynthesis" in window) {
          window.speechSynthesis.cancel();
        }
        window.dispatchEvent(
          new CustomEvent("voxtrad:audio-playback-start", {
            detail: { sourceId: streamPlayerId },
          })
        );
        const AudioCtx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext: typeof AudioContext })
            .webkitAudioContext;
        const audioCtx = new AudioCtx({ sampleRate: 24000 });
        streamAudioCtxRef.current = audioCtx;
        if (audioCtx.state === "suspended") {
          await audioCtx.resume().catch(() => {});
        }

        let nextStartTime = audioCtx.currentTime;
        const pcmChunks: Uint8Array[] = [];
        const decoder = new TextDecoder();
        let sseBuffer = "";

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          sseBuffer += decoder.decode(value, { stream: true });

          const events = sseBuffer.split("\n\n");
          sseBuffer = events.pop() || "";

          for (const evt of events) {
            const line = evt
              .split("\n")
              .find((l) => l.startsWith("data: "));
            if (!line) continue;
            const payload = JSON.parse(line.slice(6)) as {
              audio?: string;
              done?: boolean;
              error?: string;
            };
            if (payload.error) {
              throw new Error(payload.error);
            }
            if (payload.audio) {
              const rawBytes = base64ToUint8Array(payload.audio);
              pcmChunks.push(rawBytes);
              const float32 = pcm16BytesToFloat32(rawBytes);
              if (float32.length > 0) {
                const audioBuffer = audioCtx.createBuffer(
                  1,
                  float32.length,
                  24000
                );
                audioBuffer.getChannelData(0).set(float32);
                const sourceNode = audioCtx.createBufferSource();
                sourceNode.buffer = audioBuffer;
                sourceNode.connect(audioCtx.destination);
                const startAt = Math.max(audioCtx.currentTime, nextStartTime);
                sourceNode.start(startAt);
                nextStartTime = startAt + audioBuffer.duration;
              }
            }
          }
        }

        setIsStreamingPlayback(false);

        if (pcmChunks.length === 0) {
          throw new Error("Aucun audio reçu pour cette voix off.");
        }

        const wavBytes = encodeWavFromPcm16(pcmChunks, 24000, 1);
        const wavCopy = new Uint8Array(wavBytes.byteLength);
        wavCopy.set(wavBytes);
        const wavBlob = new Blob([wavCopy], { type: "audio/wav" });
        const nextUrl = URL.createObjectURL(wavBlob);
        setAudioUrl(nextUrl);
        return nextUrl;
      } else {
        const response = await fetch("/api/tts", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            text: textToSpeak,
            voiceName: activeVoice.voiceName,
            style: activeVoice.style,
            pitchSemitones: activeVoice.pitchSemitones,
            speakingRate: activeVoice.speakingRate,
            preferVoiceDesign: activeVoice.preferVoiceDesign,
          }),
          signal: controller.signal,
        });

        const payload = await parseJsonResponse<{ audioBase64: string }>(
          response,
          "Erreur lors de la synthèse vocale."
        );

        const wavBytes = base64ToUint8Array(payload.audioBase64);
        const wavCopy = new Uint8Array(wavBytes.byteLength);
        wavCopy.set(wavBytes);
        const wavBlob = new Blob([wavCopy], { type: "audio/wav" });
        const nextUrl = URL.createObjectURL(wavBlob);
        setAudioUrl(nextUrl);
        return nextUrl;
      }
    } finally {
      setIsSynthesizing(false);
      setIsStreamingPlayback(false);
    }
  };

  const handleTranslateAndGenerate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!draftSourceText.trim()) {
      setErrorMessage("Veuillez saisir ou coller un texte avant de traduire.");
      return;
    }

    setErrorMessage(null);
    setIsTranslating(true);
    setAudioUrl(null);

    try {
      const targetLabel = getLanguageLabel(targetLang);
      const translateRes = await fetch("/api/translate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: draftSourceText.trim(),
          sourceLanguage: sourceLang,
          targetLanguageLabel: targetLabel,
          targetLanguageCode: targetLang,
          tone: selectedStyle.tone,
        }),
      });

      const translatePayload = await parseJsonResponse<{
        translatedText: string;
        detectedSourceLanguage?: string;
      }>(translateRes, "La traduction a échoué.");

      const translatedText: string = translatePayload.translatedText;
      const detected: string =
        translatePayload.detectedSourceLanguage || getLanguageLabel(sourceLang);
      onChangeDraftTranslatedText(translatedText);
      setDetectedLangLabel(detected);
      setIsTranslating(false);

      let generatedAudioUrl: string | undefined;
      try {
        generatedAudioUrl = await synthesizeVoiceOver(
          translatedText,
          detected
        );
      } catch (ttsErr) {
        if ((ttsErr as Error).name === "AbortError") throw ttsErr;
        setErrorMessage(
          ttsErr instanceof Error
            ? ttsErr.message
            : "Synthèse vocale indisponible ; la traduction texte reste disponible."
        );
      }

      onSaveToHistory({
        id: `tr-${Date.now()}`,
        mode: "text",
        sourceText: draftSourceText.trim(),
        translatedText,
        sourceLangLabel: detected,
        targetLangCode: targetLang,
        targetLangLabel: targetLabel,
        voiceName: resolvedVoice.displayName,
        styleLabel: selectedStyle.label,
        createdAt: new Date().toISOString(),
        wordCount: countWords(translatedText),
        durationSeconds: estimateSpeechDurationSeconds(translatedText),
        audioUrl: generatedAudioUrl,
      });
    } catch (err) {
      if ((err as Error).name === "AbortError") return;
      setIsTranslating(false);
      setIsSynthesizing(false);
      setIsStreamingPlayback(false);
      setErrorMessage(
        err instanceof Error
          ? err.message
          : "Une erreur est survenue pendant le traitement."
      );
    }
  };

  const handleRegenerateVoiceOnly = async () => {
    if (!draftTranslatedText.trim()) return;
    try {
      const generatedAudioUrl = await synthesizeVoiceOver(
        draftTranslatedText.trim(),
        detectedLangLabel || getLanguageLabel(sourceLang)
      );
      onSaveToHistory({
        id: `tr-${Date.now()}`,
        mode: "text",
        sourceText: draftSourceText.trim(),
        translatedText: draftTranslatedText.trim(),
        sourceLangLabel: detectedLangLabel || getLanguageLabel(sourceLang),
        targetLangCode: targetLang,
        targetLangLabel: getLanguageLabel(targetLang),
        voiceName: resolvedVoice.displayName,
        styleLabel: selectedStyle.label,
        createdAt: new Date().toISOString(),
        wordCount: countWords(draftTranslatedText),
        durationSeconds: estimateSpeechDurationSeconds(draftTranslatedText),
        audioUrl: generatedAudioUrl,
      });
    } catch (err) {
      if ((err as Error).name === "AbortError") return;
      setErrorMessage(
        err instanceof Error ? err.message : "Erreur lors de la synthèse audio."
      );
    }
  };

  const handleCopyTranslated = async () => {
    if (!draftTranslatedText.trim()) return;
    await navigator.clipboard.writeText(draftTranslatedText).catch(() => {});
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  };

  const fileSlug = slugifyFilename(
    `${targetLang}-${draftTranslatedText.slice(0, 28)}`,
    "voxtrad-voix-off"
  );

  const handleDownloadWav = () => {
    if (!audioUrl) return;
    triggerUrlDownload(audioUrl, `${fileSlug}.wav`);
  };

  const handleDownloadTxt = () => {
    if (!draftTranslatedText.trim()) return;
    const content = generateTxtExport({
      sourceText: draftSourceText,
      translatedText: draftTranslatedText,
      sourceLangLabel: detectedLangLabel || getLanguageLabel(sourceLang),
      targetLangLabel: getLanguageLabel(targetLang),
      voiceName: resolvedVoice.displayName,
      styleLabel: selectedStyle.label,
      createdAt: new Date().toISOString(),
    });
    downloadTextFile(content, `${fileSlug}.txt`);
  };

  const handleDownloadSrt = () => {
    if (!draftTranslatedText.trim()) return;
    const srt = generateSrtExport(
      draftTranslatedText,
      estimateSpeechDurationSeconds(draftTranslatedText)
    );
    downloadTextFile(srt, `${fileSlug}.srt`);
  };

  const isBusy = isTranslating || isSynthesizing;

  return (
    <section aria-label="Studio de traduction texte en voix off">
      <div className="mb-6 flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-slate-900 sm:text-3xl text-balance">
            Traduction de script et voix off studio
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Traduisez un texte dans plus de 18 langues, écoutez la voix off en
            direct et téléchargez l&apos;audio WAV ou les sous-titres.
          </p>
        </div>
        <div className="text-xs text-slate-500 font-mono tabular-nums whitespace-nowrap shrink-0">
          24 kHz · WAV 16-bit · Export TXT / SRT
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

      <form
        onSubmit={handleTranslateAndGenerate}
        className="grid grid-cols-1 gap-6 lg:grid-cols-12 items-stretch"
      >
        {/* Left column: Source script */}
        <div className="flex flex-col rounded-2xl border border-slate-200/90 bg-white p-5 shadow-[0_1px_3px_rgba(37,99,235,0.04)] lg:col-span-6">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2 flex-1 min-w-[200px]">
              <label htmlFor="source-lang-select" className="sr-only">
                Langue source
              </label>
              <select
                id="source-lang-select"
                value={sourceLang}
                onChange={(e) => onChangeSourceLang(e.target.value)}
                className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm font-medium text-slate-800 focus:border-blue-600 focus:bg-white focus:outline-none"
              >
                <option value="auto">Détection automatique</option>
                {SUPPORTED_LANGUAGES.map((lang) => (
                  <option key={lang.code} value={lang.code}>
                    {lang.label} ({lang.nativeName})
                  </option>
                ))}
              </select>

              <button
                type="button"
                onClick={handleSwapLanguages}
                aria-label="Inverser les langues"
                title="Inverser les langues"
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900"
              >
                <ArrowLeftRight className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            <div>
              <input
                ref={fileInputRef}
                type="file"
                accept=".txt,.srt,.md"
                onChange={handleImportTextFile}
                className="sr-only"
                id="import-script-file"
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap shrink-0"
              >
                <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Importer .txt</span>
              </button>
            </div>
          </div>

          {/* Sample presets */}
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <span className="text-xs text-slate-500">Exemples :</span>
            {SAMPLE_SCRIPTS.map((sample) => (
              <button
                key={sample.id}
                type="button"
                onClick={() => {
                  onChangeDraftSourceText(sample.text);
                  onChangeSourceLang(sample.sourceLang);
                  onChangeTargetLang(sample.suggestedTarget);
                  setErrorMessage(null);
                }}
                className="rounded-md bg-slate-100 px-2.5 py-1 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-200 whitespace-nowrap shrink-0"
              >
                {sample.title}
              </button>
            ))}
          </div>

          <label htmlFor="source-script-input" className="sr-only">
            Texte source à traduire
          </label>
          <textarea
            id="source-script-input"
            value={draftSourceText}
            onChange={(e) => onChangeDraftSourceText(e.target.value)}
            placeholder="Saisissez ou collez votre texte à traduire en voix off…"
            rows={9}
            className="w-full flex-1 resize-y rounded-lg border border-slate-200 bg-slate-50/60 p-4 text-[15px] leading-relaxed text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:bg-white focus:outline-none"
          />

          <div className="mt-3 flex items-center justify-between text-xs text-slate-500 font-mono tabular-nums">
            <span>
              {sourceWordCount} {sourceWordCount > 1 ? "mots" : "mot"} ·{" "}
              {draftSourceText.length} caractères
            </span>
            {draftSourceText.trim() && (
              <button
                type="button"
                onClick={() => onChangeDraftSourceText("")}
                className="font-sans text-xs font-medium text-slate-500 hover:text-slate-800"
              >
                Effacer
              </button>
            )}
          </div>
        </div>

        {/* Right column: Target voice settings & output */}
        <div className="flex flex-col rounded-2xl border border-slate-200/90 bg-white p-5 shadow-[0_1px_3px_rgba(37,99,235,0.04)] lg:col-span-6">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3 mb-4">
            <div>
              <label
                htmlFor="target-lang-select"
                className="mb-1 block text-xs font-medium text-slate-600"
              >
                Langue cible
              </label>
              <select
                id="target-lang-select"
                value={targetLang}
                onChange={(e) => onChangeTargetLang(e.target.value)}
                className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm font-medium text-slate-800 focus:border-blue-600 focus:bg-white focus:outline-none"
              >
                {SUPPORTED_LANGUAGES.map((lang) => (
                  <option key={lang.code} value={lang.code}>
                    {lang.label}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <div className="mb-1 flex items-center justify-between gap-2">
                <label
                  htmlFor="voice-persona-select"
                  className="block text-xs font-medium text-slate-600"
                >
                  Voix off
                </label>
                <button
                  type="button"
                  onClick={onOpenVoiceClone}
                  className="text-[11px] font-medium text-blue-600 hover:text-blue-800 whitespace-nowrap"
                >
                  Cloner ma voix
                </button>
              </div>
              <select
                id="voice-persona-select"
                value={selectedVoice}
                onChange={(e) => onChangeSelectedVoice(e.target.value)}
                className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm font-medium text-slate-800 focus:border-blue-600 focus:bg-white focus:outline-none"
              >
                {clonedVoices.length > 0 && (
                  <optgroup label="Mes voix clonées">
                    {clonedVoices.map((cv) => (
                      <option
                        key={cv.id}
                        value={makeClonedVoiceSelection(cv.id)}
                      >
                        {cv.name} (clonée)
                      </option>
                    ))}
                  </optgroup>
                )}
                <optgroup label="Voix studio">
                  {VOICE_PERSONAS.map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.label}
                    </option>
                  ))}
                </optgroup>
              </select>
            </div>

            <div>
              <label
                htmlFor="voice-style-select"
                className="mb-1 block text-xs font-medium text-slate-600"
              >
                Interprétation
              </label>
              <select
                id="voice-style-select"
                value={stylePresetId}
                onChange={(e) => setStylePresetId(e.target.value)}
                className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm font-medium text-slate-800 focus:border-blue-600 focus:bg-white focus:outline-none"
              >
                {VOICE_STYLE_PRESETS.map((preset) => (
                  <option key={preset.id} value={preset.id}>
                    {preset.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <p className="mb-4 text-xs text-slate-500">
            {resolvedVoice.clonedVoice
              ? `Voix clonée : ${resolvedVoice.clonedVoice.timbreSummary}`
              : VOICE_PERSONAS.find((v) => v.id === resolvedVoice.voiceName)
                  ?.profile}
          </p>

          <div className="mb-4 flex flex-wrap items-center justify-between gap-3 border-y border-slate-100 py-3">
            <label
              htmlFor="stream-toggle"
              className="flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer"
            >
              <input
                id="stream-toggle"
                type="checkbox"
                checked={streamAudioImmediately}
                onChange={(e) => setStreamAudioImmediately(e.target.checked)}
                className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-600"
              />
              <span>Écoute audio fluide dès la génération</span>
            </label>

            <button
              type="submit"
              disabled={isBusy}
              className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-blue-300 whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600"
            >
              {isBusy ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                  <span>
                    {isTranslating
                      ? "Traduction en cours…"
                      : "Génération voix off…"}
                  </span>
                </>
              ) : (
                <>
                  <Languages className="h-4 w-4" aria-hidden="true" />
                  <span>Traduire &amp; Générer la voix off</span>
                </>
              )}
            </button>
          </div>

          {/* Output text area */}
          <div className="flex flex-1 flex-col">
            <div className="mb-2 flex items-center justify-between gap-2">
              <label
                htmlFor="translated-script-output"
                className="text-xs font-medium text-slate-600"
              >
                Texte traduit
                {detectedLangLabel ? ` · Source : ${detectedLangLabel}` : ""}
              </label>
              <div className="flex items-center gap-2">
                {draftTranslatedText.trim() && (
                  <>
                    <button
                      type="button"
                      onClick={handleCopyTranslated}
                      className="inline-flex items-center gap-1 text-xs font-medium text-slate-600 hover:text-slate-900"
                    >
                      {copied ? (
                        <>
                          <Check className="h-3.5 w-3.5 text-emerald-600" aria-hidden="true" />
                          <span>Copié</span>
                        </>
                      ) : (
                        <>
                          <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Copier</span>
                        </>
                      )}
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={handleRegenerateVoiceOnly}
                      className="inline-flex items-center gap-1 text-xs font-medium text-blue-600 hover:text-blue-800 disabled:opacity-50"
                    >
                      <Volume2 className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Mettre à jour la voix</span>
                    </button>
                  </>
                )}
              </div>
            </div>

            <textarea
              id="translated-script-output"
              value={draftTranslatedText}
              onChange={(e) => onChangeDraftTranslatedText(e.target.value)}
              placeholder="La traduction apparaîtra ici. Vous pourrez l'éditer librement avant de la réécouter ou de la télécharger."
              rows={6}
              className="w-full flex-1 resize-y rounded-lg border border-slate-200 bg-slate-50/40 p-4 text-[15px] leading-relaxed text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:bg-white focus:outline-none"
            />

            <div className="mt-2 mb-4 flex items-center justify-between text-xs text-slate-500 font-mono tabular-nums">
              <span>
                {translatedWordCount} {translatedWordCount > 1 ? "mots" : "mot"}
              </span>
              <span>
                Durée estimée : ~{estimatedSeconds} s
              </span>
            </div>

            <AudioPlayer
              audioUrl={audioUrl}
              isStreaming={isStreamingPlayback}
              label={`Voix ${resolvedVoice.displayName} · ${getLanguageLabel(targetLang)}`}
              onDownloadWav={handleDownloadWav}
              onDownloadTxt={handleDownloadTxt}
              onDownloadSrt={handleDownloadSrt}
              hasTextExport={Boolean(draftTranslatedText.trim())}
              fallbackText={draftTranslatedText}
              fallbackLangCode={targetLang}
            />
          </div>
        </div>
      </form>
    </section>
  );
};
