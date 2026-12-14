import React, { useEffect, useId, useRef, useState } from "react";
import { AudioLines, FileAudio, Loader2, Upload } from "lucide-react";
import { parseJsonResponse } from "../utils/api";
import { base64ToUint8Array, uint8ArrayToBase64 } from "../utils/audio";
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

interface AudioFileTranslatorProps {
  targetLang: string;
  onChangeTargetLang: (code: string) => void;
  onSaveToHistory: (item: TranslationHistoryItem) => void;
  clonedVoices: ClonedVoiceProfile[];
  selectedVoice: string;
  onChangeSelectedVoice: (value: string) => void;
  onOpenVoiceClone: () => void;
}

const MAX_FILE_SIZE_BYTES = 15 * 1024 * 1024;

export const AudioFileTranslator: React.FC<AudioFileTranslatorProps> = ({
  targetLang,
  onChangeTargetLang,
  onSaveToHistory,
  clonedVoices,
  selectedVoice,
  onChangeSelectedVoice,
  onOpenVoiceClone,
}) => {
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [sourceAudioUrl, setSourceAudioUrl] = useState<string | null>(null);
  const [stylePresetId, setStylePresetId] = useState<string>(
    VOICE_STYLE_PRESETS[0].id
  );

  const [isProcessing, setIsProcessing] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [warningMessage, setWarningMessage] = useState<string | null>(null);

  const [sourceTranscript, setSourceTranscript] = useState("");
  const [detectedSourceLang, setDetectedSourceLang] = useState("");
  const [translatedText, setTranslatedText] = useState("");
  const [outputAudioUrl, setOutputAudioUrl] = useState<string | null>(null);

  const sourcePlayerId = useId();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const sourceAudioRef = useRef<HTMLAudioElement | null>(null);

  useEffect(() => {
    const handleOtherAudioStarted = (ev: Event) => {
      const custom = ev as CustomEvent<{ sourceId?: string }>;
      if (custom.detail?.sourceId === sourcePlayerId) return;
      if (sourceAudioRef.current && !sourceAudioRef.current.paused) {
        sourceAudioRef.current.pause();
      }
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
  }, [sourcePlayerId]);

  const selectedStyle =
    VOICE_STYLE_PRESETS.find((s) => s.id === stylePresetId) ||
    VOICE_STYLE_PRESETS[0];

  const resolvedVoice = resolveVoiceSelection(
    selectedVoice,
    clonedVoices,
    selectedStyle.promptStyle
  );

  const handleFileChange = (file: File | null) => {
    if (!file) return;
    if (file.size > MAX_FILE_SIZE_BYTES) {
      setErrorMessage(
        "Le fichier dépasse 15 Mo. Choisissez un extrait audio plus léger."
      );
      return;
    }
    setErrorMessage(null);
    setSelectedFile(file);
    setSourceAudioUrl(URL.createObjectURL(file));
    setSourceTranscript("");
    setTranslatedText("");
    setOutputAudioUrl(null);
  };

  const handleProcessAudioFile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedFile) {
      setErrorMessage("Sélectionnez d'abord un fichier audio à traduire.");
      return;
    }

    setIsProcessing(true);
    setErrorMessage(null);
    setWarningMessage(null);

    try {
      const arrayBuffer = await selectedFile.arrayBuffer();
      const base64Audio = uint8ArrayToBase64(new Uint8Array(arrayBuffer));
      const ext = selectedFile.name.split(".").pop()?.toLowerCase() || "";
      let mimeType = selectedFile.type || "";
      if (mimeType === "audio/x-wav" || mimeType === "audio/wave") {
        mimeType = "audio/wav";
      } else if (mimeType === "audio/mpeg" || mimeType === "audio/x-mp3") {
        mimeType = "audio/mp3";
      } else if (!mimeType) {
        const extMap: Record<string, string> = {
          mp3: "audio/mp3",
          wav: "audio/wav",
          webm: "audio/webm",
          ogg: "audio/ogg",
          m4a: "audio/mp4",
          mp4: "audio/mp4",
          aac: "audio/aac",
          flac: "audio/flac",
        };
        mimeType = extMap[ext] || "audio/mp3";
      }

      const activeVoice = resolveVoiceSelection(
        selectedVoice,
        clonedVoices,
        selectedStyle.promptStyle
      );

      const response = await fetch("/api/audio-translate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          audioBase64: base64Audio,
          mimeType,
          targetLanguageLabel: getLanguageLabel(targetLang),
          targetLanguageCode: targetLang,
          voiceName: activeVoice.voiceName,
          style: activeVoice.style,
          tone: selectedStyle.tone,
          generateVoiceOver: true,
          pitchSemitones: activeVoice.pitchSemitones,
          speakingRate: activeVoice.speakingRate,
          preferVoiceDesign: activeVoice.preferVoiceDesign,
        }),
      });

      const payload = await parseJsonResponse<{
        sourceTranscript?: string;
        detectedSourceLanguage?: string;
        translatedText: string;
        audioBase64?: string;
        ttsWarning?: string;
      }>(response, "Erreur lors de la traduction du fichier audio.");

      setSourceTranscript(payload.sourceTranscript || "");
      setDetectedSourceLang(payload.detectedSourceLanguage || "Détectée");
      setTranslatedText(payload.translatedText || "");

      if (payload.ttsWarning) {
        setWarningMessage(payload.ttsWarning);
      }

      let nextOutputUrl: string | undefined;
      if (payload.audioBase64) {
        const wavBytes = base64ToUint8Array(payload.audioBase64);
        const wavCopy = new Uint8Array(wavBytes.byteLength);
        wavCopy.set(wavBytes);
        const wavBlob = new Blob([wavCopy], { type: "audio/wav" });
        nextOutputUrl = URL.createObjectURL(wavBlob);
        setOutputAudioUrl(nextOutputUrl);
      } else {
        setOutputAudioUrl(null);
      }

      onSaveToHistory({
        id: `aud-${Date.now()}`,
        mode: "audio",
        sourceText: payload.sourceTranscript || selectedFile.name,
        translatedText: payload.translatedText,
        sourceLangLabel: payload.detectedSourceLanguage || "Audio",
        targetLangCode: targetLang,
        targetLangLabel: getLanguageLabel(targetLang),
        voiceName: activeVoice.displayName,
        styleLabel: selectedStyle.label,
        createdAt: new Date().toISOString(),
        wordCount: countWords(payload.translatedText),
        durationSeconds: estimateSpeechDurationSeconds(payload.translatedText),
        audioUrl: nextOutputUrl,
      });
    } catch (err) {
      setErrorMessage(
        err instanceof Error
          ? err.message
          : "Impossible de traiter ce fichier audio."
      );
    } finally {
      setIsProcessing(false);
    }
  };

  const fileSlug = slugifyFilename(
    `${selectedFile?.name.replace(/\.[^.]+$/, "") || "audio"}-${targetLang}`,
    "voxtrad-audio"
  );

  const handleDownloadWav = () => {
    if (!outputAudioUrl) return;
    triggerUrlDownload(outputAudioUrl, `${fileSlug}.wav`);
  };

  const handleDownloadTxt = () => {
    if (!translatedText.trim()) return;
    const txt = generateTxtExport({
      sourceText: sourceTranscript,
      translatedText,
      sourceLangLabel: detectedSourceLang || "Audio importé",
      targetLangLabel: getLanguageLabel(targetLang),
      voiceName: resolvedVoice.displayName,
      styleLabel: selectedStyle.label,
      createdAt: new Date().toISOString(),
    });
    downloadTextFile(txt, `${fileSlug}.txt`);
  };

  const handleDownloadSrt = () => {
    if (!translatedText.trim()) return;
    const srt = generateSrtExport(
      translatedText,
      estimateSpeechDurationSeconds(translatedText)
    );
    downloadTextFile(srt, `${fileSlug}.srt`);
  };

  return (
    <section aria-label="Traduction d'un fichier audio en voix off">
      <div className="mb-6 flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-slate-900 sm:text-3xl text-balance">
            Traduction de fichier audio en voix off
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Importez un enregistrement MP3, WAV ou WEBM : nous le transcrivons,
            le traduisons et générons sa nouvelle voix off téléchargeable.
          </p>
        </div>
        <div className="text-xs text-slate-500 font-mono tabular-nums whitespace-nowrap shrink-0">
          Formats MP3 / WAV / M4A / WEBM · Max 15 Mo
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

      {warningMessage && (
        <div
          role="status"
          className="mb-6 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900"
        >
          {warningMessage} Vous pouvez tout de même copier et télécharger les
          fichiers texte (.txt) et sous-titres (.srt).
        </div>
      )}

      <form
        onSubmit={handleProcessAudioFile}
        className="grid grid-cols-1 gap-6 lg:grid-cols-12 items-stretch"
      >
        {/* Left: Upload + target settings */}
        <div className="flex flex-col rounded-2xl border border-slate-200/90 bg-white p-5 shadow-[0_1px_3px_rgba(37,99,235,0.04)] lg:col-span-5">
          <input
            ref={fileInputRef}
            type="file"
            accept="audio/*"
            onChange={(e) => handleFileChange(e.target.files?.[0] || null)}
            className="sr-only"
            id="audio-upload-input"
          />

          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="flex flex-col items-center justify-center rounded-xl border border-dashed border-slate-300 bg-slate-50 px-6 py-8 text-center transition-colors hover:border-blue-500 hover:bg-blue-50/40"
          >
            <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-lg bg-white border border-slate-200 text-slate-700">
              {selectedFile ? (
                <FileAudio className="h-5 w-5 text-blue-600" aria-hidden="true" />
              ) : (
                <Upload className="h-5 w-5" aria-hidden="true" />
              )}
            </div>
            <span className="text-sm font-semibold text-slate-900">
              {selectedFile
                ? selectedFile.name
                : "Choisir un fichier audio"}
            </span>
            <span className="mt-1 text-xs text-slate-500 font-mono tabular-nums">
              {selectedFile
                ? `${(selectedFile.size / (1024 * 1024)).toFixed(2)} Mo`
                : "MP3, WAV, M4A, OGG ou WEBM"}
            </span>
          </button>

          {sourceAudioUrl && (
            <div className="mt-4">
              <p className="mb-1.5 text-xs font-medium text-slate-600">
                Aperçu audio original
              </p>
              <audio
                ref={sourceAudioRef}
                controls
                src={sourceAudioUrl}
                onPlay={() => {
                  window.dispatchEvent(
                    new CustomEvent("voxtrad:audio-playback-start", {
                      detail: { sourceId: sourcePlayerId },
                    })
                  );
                }}
                className="w-full h-10"
              />
            </div>
          )}

          <div className="mt-5 grid grid-cols-1 gap-3">
            <div>
              <label
                htmlFor="audio-target-lang"
                className="mb-1 block text-xs font-medium text-slate-600"
              >
                Langue cible
              </label>
              <select
                id="audio-target-lang"
                value={targetLang}
                onChange={(e) => onChangeTargetLang(e.target.value)}
                className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm font-medium text-slate-800 focus:border-blue-600 focus:bg-white focus:outline-none"
              >
                {SUPPORTED_LANGUAGES.map((lang) => (
                  <option key={lang.code} value={lang.code}>
                    {lang.label} ({lang.nativeName})
                  </option>
                ))}
              </select>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <div className="mb-1 flex items-center justify-between gap-2">
                  <label
                    htmlFor="audio-voice-select"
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
                  id="audio-voice-select"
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
                  htmlFor="audio-style-select"
                  className="mb-1 block text-xs font-medium text-slate-600"
                >
                  Style vocal
                </label>
                <select
                  id="audio-style-select"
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
          </div>

          <button
            type="submit"
            disabled={isProcessing || !selectedFile}
            className="mt-6 inline-flex w-full items-center justify-center gap-2 rounded-lg bg-blue-600 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-slate-300"
          >
            {isProcessing ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                <span>Transcription et doublage en cours…</span>
              </>
            ) : (
              <>
                <AudioLines className="h-4 w-4" aria-hidden="true" />
                <span>Transcrire, traduire &amp; doubler</span>
              </>
            )}
          </button>
        </div>

        {/* Right: Results */}
        <div className="flex flex-col rounded-2xl border border-slate-200/90 bg-white p-5 shadow-[0_1px_3px_rgba(37,99,235,0.04)] lg:col-span-7">
          <div className="mb-4">
            <h2 className="mb-1.5 text-xs font-medium text-slate-600">
              Transcription détectée
              {detectedSourceLang ? ` · ${detectedSourceLang}` : ""}
            </h2>
            <div className="min-h-[110px] rounded-lg border border-slate-100 bg-slate-50 p-3.5 text-sm leading-relaxed text-slate-700 whitespace-pre-wrap">
              {sourceTranscript || (
                <span className="text-slate-400">
                  La transcription du fichier importé apparaîtra ici.
                </span>
              )}
            </div>
          </div>

          <div className="mb-4 flex-1 flex flex-col">
            <h2 className="mb-1.5 text-xs font-medium text-slate-600">
              Script traduit ({getLanguageLabel(targetLang)})
            </h2>
            <div className="min-h-[130px] flex-1 rounded-lg border border-slate-100 bg-slate-50 p-3.5 text-[15px] leading-relaxed text-slate-900 whitespace-pre-wrap">
              {translatedText || (
                <span className="text-slate-400">
                  Le texte traduit prêt pour la voix off apparaîtra ici.
                </span>
              )}
            </div>
          </div>

          <AudioPlayer
            audioUrl={outputAudioUrl}
            label={`Doublage voix ${resolvedVoice.displayName} · ${getLanguageLabel(targetLang)}`}
            onDownloadWav={handleDownloadWav}
            onDownloadTxt={handleDownloadTxt}
            onDownloadSrt={handleDownloadSrt}
            hasTextExport={Boolean(translatedText.trim())}
            fallbackText={translatedText}
            fallbackLangCode={targetLang}
          />
        </div>
      </form>
    </section>
  );
};
