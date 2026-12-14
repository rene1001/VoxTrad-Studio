import React, { useEffect, useId, useRef, useState } from "react";
import {
  ArrowRight,
  Check,
  Loader2,
  Mic,
  RotateCcw,
  Square,
  Trash2,
  Upload,
  Volume2,
} from "lucide-react";
import { trackAnalyticsEvent } from "../utils/analytics";
import { parseJsonResponse } from "../utils/api";
import {
  base64ToUint8Array,
  computeRmsLevel,
  formatAudioDuration,
  uint8ArrayToBase64,
} from "../utils/audio";
import { triggerUrlDownload } from "../utils/download";
import { VOICE_PERSONAS } from "../utils/languages";
import {
  BaseVoiceId,
  clampPitchSemitones,
  clampSpeakingRate,
  ClonedVoiceProfile,
  makeClonedVoiceSelection,
  VOICE_CLONE_SAMPLE_SCRIPTS,
} from "../utils/voiceCloning";
import { AudioPlayer } from "./AudioPlayer";

interface VoiceCloneStudioProps {
  clonedVoices: ClonedVoiceProfile[];
  onAddClonedVoice: (voice: ClonedVoiceProfile) => void;
  onUpdateClonedVoice: (voice: ClonedVoiceProfile) => void;
  onDeleteClonedVoice: (id: string) => void;
  onUseVoiceInTextStudio: (voiceSelection: string) => void;
}

const MAX_SAMPLE_BYTES = 15 * 1024 * 1024;

export const VoiceCloneStudio: React.FC<VoiceCloneStudioProps> = ({
  clonedVoices,
  onAddClonedVoice,
  onUpdateClonedVoice,
  onDeleteClonedVoice,
  onUseVoiceInTextStudio,
}) => {
  const samplePlayerId = useId();
  const [voiceLabel, setVoiceLabel] = useState("Ma voix (Studio)");
  const [selectedSampleScriptId, setSelectedSampleScriptId] = useState<string>(
    VOICE_CLONE_SAMPLE_SCRIPTS[0].id
  );

  // Sample capture state (either mic recording or uploaded file)
  const [isRecording, setIsRecording] = useState(false);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [micLevel, setMicLevel] = useState(0);
  const [sampleBlob, setSampleBlob] = useState<Blob | null>(null);
  const [sampleAudioUrl, setSampleAudioUrl] = useState<string | null>(null);
  const [sampleFilename, setSampleFilename] = useState<string>("");
  const [sampleDurationSeconds, setSampleDurationSeconds] = useState(0);

  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  // Voice testing state
  const [testingVoiceId, setTestingVoiceId] = useState<string | null>(null);
  const [testPhrase, setTestPhrase] = useState(
    "Bonjour ! Voici un aperçu fidèle de ma voix clonée, prête à parler dans dix-huit langues."
  );
  const [testAudioByVoiceId, setTestAudioByVoiceId] = useState<
    Record<string, string>
  >({});

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const recordedChunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<number | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const rafRef = useRef<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const sampleAudioRef = useRef<HTMLAudioElement | null>(null);

  const activeScript =
    VOICE_CLONE_SAMPLE_SCRIPTS.find((s) => s.id === selectedSampleScriptId) ||
    VOICE_CLONE_SAMPLE_SCRIPTS[0];

  useEffect(() => {
    const handleOtherAudioStarted = (ev: Event) => {
      const custom = ev as CustomEvent<{ sourceId?: string }>;
      if (custom.detail?.sourceId === samplePlayerId) return;
      if (sampleAudioRef.current && !sampleAudioRef.current.paused) {
        sampleAudioRef.current.pause();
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
  }, [samplePlayerId]);

  const stopRecordingResources = () => {
    if (timerRef.current) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (rafRef.current) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (audioCtxRef.current) {
      audioCtxRef.current.close().catch(() => {});
      audioCtxRef.current = null;
    }
    if (mediaStreamRef.current) {
      for (const track of mediaStreamRef.current.getTracks()) {
        track.stop();
      }
      mediaStreamRef.current = null;
    }
    setMicLevel(0);
  };

  useEffect(() => {
    return () => {
      stopRecordingResources();
    };
  }, []);

  const handleStartRecording = async () => {
    setErrorMessage(null);
    setSuccessMessage(null);

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setErrorMessage(
        "L'enregistrement microphone n'est pas disponible dans ce navigateur. Importez plutôt un fichier audio."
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
      recordedChunksRef.current = [];

      const mimeType = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
        ? "audio/webm;codecs=opus"
        : MediaRecorder.isTypeSupported("audio/webm")
        ? "audio/webm"
        : "";

      const recorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);
      mediaRecorderRef.current = recorder;

      const startedAt = Date.now();
      recorder.ondataavailable = (evt) => {
        if (evt.data.size > 0) {
          recordedChunksRef.current.push(evt.data);
        }
      };

      recorder.onstop = () => {
        const blob = new Blob(recordedChunksRef.current, {
          type: recorder.mimeType || "audio/webm",
        });
        const elapsed = Math.max(
          1,
          Math.round((Date.now() - startedAt) / 1000)
        );
        setSampleBlob(blob);
        setSampleAudioUrl(URL.createObjectURL(blob));
        setSampleFilename(`enregistrement-voix-${elapsed}s.webm`);
        setSampleDurationSeconds(elapsed);
        stopRecordingResources();
        setIsRecording(false);
      };

      // Live RMS meter
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext })
          .webkitAudioContext;
      const ctx = new AudioCtx();
      audioCtxRef.current = ctx;
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      source.connect(analyser);
      const buffer = new Float32Array(analyser.fftSize);
      const updateMeter = () => {
        analyser.getFloatTimeDomainData(buffer);
        setMicLevel(computeRmsLevel(buffer));
        rafRef.current = window.requestAnimationFrame(updateMeter);
      };
      rafRef.current = window.requestAnimationFrame(updateMeter);

      setRecordingSeconds(0);
      timerRef.current = window.setInterval(() => {
        setRecordingSeconds((s) => s + 1);
      }, 1000);

      recorder.start(250);
      setIsRecording(true);
    } catch {
      stopRecordingResources();
      setErrorMessage(
        "Accès au microphone refusé. Autorisez le micro ou importez un extrait audio."
      );
    }
  };

  const handleStopRecording = () => {
    if (
      mediaRecorderRef.current &&
      mediaRecorderRef.current.state !== "inactive"
    ) {
      mediaRecorderRef.current.stop();
    } else {
      stopRecordingResources();
      setIsRecording(false);
    }
  };

  const handleSampleFileSelected = (file: File | null) => {
    if (!file) return;
    if (file.size > MAX_SAMPLE_BYTES) {
      setErrorMessage(
        "L'échantillon dépasse 15 Mo. Choisissez un extrait de 10 à 30 secondes."
      );
      return;
    }
    setErrorMessage(null);
    setSuccessMessage(null);
    setSampleBlob(file);
    setSampleAudioUrl(URL.createObjectURL(file));
    setSampleFilename(file.name);
    setSampleDurationSeconds(0);
  };

  const handleAnalyzeAndCreateClone = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!sampleBlob) {
      setErrorMessage(
        "Enregistrez votre voix au microphone ou importez un fichier audio avant de créer le clone."
      );
      return;
    }
    const cleanName = voiceLabel.trim() || "Ma voix clonée";

    setIsAnalyzing(true);
    setErrorMessage(null);
    setSuccessMessage(null);

    try {
      const bytes = new Uint8Array(await sampleBlob.arrayBuffer());
      const audioBase64 = uint8ArrayToBase64(bytes);
      const mimeType =
        sampleBlob.type?.split(";")[0] ||
        (sampleFilename.endsWith(".mp3")
          ? "audio/mp3"
          : sampleFilename.endsWith(".wav")
          ? "audio/wav"
          : "audio/webm");

      const res = await fetch("/api/voice-clone/analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          audioBase64,
          mimeType,
          customName: cleanName,
        }),
      });

      const analyzed = await parseJsonResponse<{
        baseVoiceName: BaseVoiceId;
        voiceDesignPrompt: string;
        pitchSemitones: number;
        speakingRate: number;
        timbreSummary: string;
        pitchLabel: string;
        cadenceLabel: string;
        transcriptPreview?: string;
      }>(res, "L'analyse acoustique de votre voix a échoué.");

      const newClone: ClonedVoiceProfile = {
        id: `cv-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        name: cleanName,
        baseVoiceName: analyzed.baseVoiceName,
        voiceDesignPrompt: analyzed.voiceDesignPrompt,
        pitchSemitones: clampPitchSemitones(analyzed.pitchSemitones),
        speakingRate: clampSpeakingRate(analyzed.speakingRate),
        timbreSummary: analyzed.timbreSummary,
        pitchLabel: analyzed.pitchLabel,
        cadenceLabel: analyzed.cadenceLabel,
        sampleDurationSeconds: sampleDurationSeconds || 10,
        createdAt: new Date().toISOString(),
        sampleAudioUrl: sampleAudioUrl || undefined,
      };

      onAddClonedVoice(newClone);
      setSuccessMessage(
        `Profil vocal « ${cleanName} » créé ! Vous pouvez désormais le sélectionner dans Studio Texte, Fichier Audio et YouTube & Facebook.`
      );
      trackAnalyticsEvent("voice_clone_created", {
        base_voice: newClone.baseVoiceName,
      });
    } catch (err) {
      setErrorMessage(
        err instanceof Error
          ? err.message
          : "Impossible d'analyser cet échantillon vocal."
      );
    } finally {
      setIsAnalyzing(false);
    }
  };

  const handleTestClonedVoice = async (voice: ClonedVoiceProfile) => {
    const text = testPhrase.trim();
    if (!text) return;

    setTestingVoiceId(voice.id);
    setErrorMessage(null);
    try {
      const response = await fetch("/api/tts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text,
          voiceName: voice.baseVoiceName,
          style: voice.voiceDesignPrompt,
          pitchSemitones: voice.pitchSemitones,
          speakingRate: voice.speakingRate,
          preferVoiceDesign: true,
        }),
      });

      const payload = await parseJsonResponse<{ audioBase64: string }>(
        response,
        "Impossible de synthétiser l'aperçu vocal."
      );

      const wavBytes = base64ToUint8Array(payload.audioBase64);
      const wavCopy = new Uint8Array(wavBytes.byteLength);
      wavCopy.set(wavBytes);
      const blob = new Blob([wavCopy], { type: "audio/wav" });
      const url = URL.createObjectURL(blob);

      setTestAudioByVoiceId((prev) => ({ ...prev, [voice.id]: url }));
    } catch (err) {
      setErrorMessage(
        err instanceof Error
          ? err.message
          : "Erreur lors du test de la voix clonée."
      );
    } finally {
      setTestingVoiceId(null);
    }
  };

  return (
    <section aria-label="Clonage vocal personnalisé">
      <div className="mb-6 flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-slate-900 sm:text-3xl text-balance">
            Cloner votre voix pour le doublage
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Enregistrez 10 à 20 secondes de votre voix (ou importez un extrait)
            pour créer un profil vocal réutilisable dans tous vos doublages
            multilingues.
          </p>
        </div>
        <div className="text-xs text-slate-500 font-mono tabular-nums whitespace-nowrap shrink-0">
          Profil acoustique · Calibrage 24 kHz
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

      {successMessage && (
        <div
          role="status"
          className="mb-6 flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900"
        >
          <Check className="h-4 w-4 shrink-0 text-emerald-700" aria-hidden="true" />
          <span>{successMessage}</span>
        </div>
      )}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12 items-start">
        {/* Left column: Capture & Analyze */}
        <form
          onSubmit={handleAnalyzeAndCreateClone}
          className="rounded-2xl border border-slate-200/90 bg-white p-5 shadow-[0_1px_3px_rgba(37,99,235,0.04)] lg:col-span-5"
        >
          <h2 className="font-display text-base font-semibold text-slate-900">
            1. Capturer un échantillon de votre voix
          </h2>
          <p className="mt-1 mb-4 text-xs text-slate-500">
            Parlez clairement dans un endroit calme pendant 8 à 20 secondes.
          </p>

          <div className="mb-4">
            <label
              htmlFor="clone-voice-name"
              className="mb-1 block text-xs font-medium text-slate-700"
            >
              Nom de votre profil vocal
            </label>
            <input
              id="clone-voice-name"
              type="text"
              value={voiceLabel}
              onChange={(e) => setVoiceLabel(e.target.value)}
              maxLength={48}
              placeholder="Ex. : Ma voix (Studio)"
              className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:bg-white focus:outline-none"
            />
          </div>

          {/* Reading prompt helper */}
          <div className="mb-4 rounded-lg border border-slate-200 bg-slate-50 p-3.5">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-medium text-slate-700">
                Texte suggéré à lire :
              </span>
              <div className="flex items-center gap-1">
                {VOICE_CLONE_SAMPLE_SCRIPTS.map((script) => (
                  <button
                    key={script.id}
                    type="button"
                    onClick={() => setSelectedSampleScriptId(script.id)}
                    className={`rounded-md px-2 py-1 text-[11px] font-medium transition-colors ${
                      selectedSampleScriptId === script.id
                        ? "bg-blue-600 text-white"
                        : "bg-white text-slate-600 border border-slate-200 hover:bg-slate-100"
                    }`}
                  >
                    {script.title.split("·")[1]?.trim() || script.title}
                  </button>
                ))}
              </div>
            </div>
            <p className="text-xs leading-relaxed text-slate-700">
              « {activeScript.text} »
            </p>
          </div>

          {/* Microphone recorder + Upload */}
          <div className="mb-4 flex flex-wrap items-center gap-3">
            {isRecording ? (
              <button
                type="button"
                onClick={handleStopRecording}
                className="inline-flex flex-1 items-center justify-center gap-2 rounded-lg bg-red-600 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-red-700 whitespace-nowrap"
              >
                <Square className="h-4 w-4" aria-hidden="true" />
                <span>
                  Arrêter ({formatAudioDuration(recordingSeconds)})
                </span>
              </button>
            ) : (
              <button
                type="button"
                onClick={handleStartRecording}
                className="inline-flex flex-1 items-center justify-center gap-2 rounded-lg border border-blue-200 bg-blue-50 px-4 py-2.5 text-sm font-semibold text-blue-800 transition-colors hover:bg-blue-100 whitespace-nowrap"
              >
                <Mic className="h-4 w-4 text-blue-600" aria-hidden="true" />
                <span>Enregistrer au micro</span>
              </button>
            )}

            <input
              ref={fileInputRef}
              type="file"
              accept="audio/*"
              onChange={(e) =>
                handleSampleFileSelected(e.target.files?.[0] || null)
              }
              className="sr-only"
              id="voice-clone-upload"
            />
            <button
              type="button"
              disabled={isRecording}
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 py-2.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0"
            >
              <Upload className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Importer audio</span>
            </button>
          </div>

          {isRecording && (
            <div className="mb-4">
              <div className="mb-1 flex items-center justify-between text-xs text-slate-600 font-mono tabular-nums">
                <span>Capture micro en cours</span>
                <span>{Math.round(micLevel * 100)}%</span>
              </div>
              <div className="h-2 w-full overflow-hidden rounded-full bg-slate-200">
                <div
                  className="h-full bg-red-600 transition-all duration-75"
                  style={{ width: `${Math.min(100, Math.round(micLevel * 100))}%` }}
                />
              </div>
            </div>
          )}

          {sampleAudioUrl && !isRecording && (
            <div className="mb-4 rounded-lg border border-slate-200 bg-slate-50 p-3">
              <div className="mb-2 flex items-center justify-between gap-2 text-xs text-slate-600">
                <span className="font-medium text-slate-800 truncate">
                  {sampleFilename}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setSampleBlob(null);
                    setSampleAudioUrl(null);
                    setSampleFilename("");
                    setSampleDurationSeconds(0);
                  }}
                  className="inline-flex items-center gap-1 text-slate-500 hover:text-slate-800 shrink-0"
                >
                  <RotateCcw className="h-3 w-3" aria-hidden="true" />
                  <span>Effacer</span>
                </button>
              </div>
              <audio
                ref={sampleAudioRef}
                controls
                src={sampleAudioUrl}
                onPlay={() => {
                  window.dispatchEvent(
                    new CustomEvent("voxtrad:audio-playback-start", {
                      detail: { sourceId: samplePlayerId },
                    })
                  );
                }}
                className="h-9 w-full"
              />
            </div>
          )}

          <button
            type="submit"
            disabled={isAnalyzing || isRecording || !sampleBlob}
            className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-blue-600 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-slate-300"
          >
            {isAnalyzing ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                <span>Analyse acoustique et clonage…</span>
              </>
            ) : (
              <>
                <Volume2 className="h-4 w-4" aria-hidden="true" />
                <span>Analyser &amp; Cloner ma voix</span>
              </>
            )}
          </button>
        </form>

        {/* Right column: Cloned Voices Library & Testing */}
        <div className="space-y-4 lg:col-span-7">
          <div className="rounded-2xl border border-slate-200/90 bg-white p-5 shadow-[0_1px_3px_rgba(37,99,235,0.04)]">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-display text-base font-semibold text-slate-800">
                2. Mes voix clonées ({clonedVoices.length})
              </h2>
              <span className="text-xs text-slate-500">
                Disponibles dans Texte, Audio &amp; Vidéo
              </span>
            </div>

            <div className="mb-4">
              <label
                htmlFor="clone-test-phrase"
                className="mb-1 block text-xs font-medium text-slate-600"
              >
                Phrase de test pour écouter vos clones
              </label>
              <input
                id="clone-test-phrase"
                type="text"
                value={testPhrase}
                onChange={(e) => setTestPhrase(e.target.value)}
                className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-800 focus:border-blue-600 focus:bg-white focus:outline-none"
              />
            </div>

            {clonedVoices.length === 0 ? (
              <div className="rounded-lg border border-dashed border-slate-200 bg-slate-50/70 px-6 py-10 text-center">
                <p className="text-sm font-medium text-slate-700">
                  Aucune voix clonée enregistrée pour l&apos;instant.
                </p>
                <p className="mt-1 text-xs text-slate-500">
                  Enregistrez ou importez un extrait de votre voix à gauche pour
                  créer votre premier profil vocal personnalisé.
                </p>
              </div>
            ) : (
              <div className="space-y-4">
                {clonedVoices.map((voice) => {
                  const testAudioUrl = testAudioByVoiceId[voice.id] || null;
                  const isTesting = testingVoiceId === voice.id;
                  return (
                    <article
                      key={voice.id}
                      className="rounded-xl border border-slate-200 bg-slate-50/50 p-4"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="min-w-0 flex-1">
                          <h3 className="font-display text-base font-semibold text-slate-800">
                            {voice.name}
                          </h3>
                          <p className="mt-0.5 text-xs text-slate-600">
                            {voice.timbreSummary}
                          </p>
                          <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-slate-500 font-mono tabular-nums">
                            <span>Base : {voice.baseVoiceName}</span>
                            <span aria-hidden="true">·</span>
                            <span>Registre : {voice.pitchLabel}</span>
                            <span aria-hidden="true">·</span>
                            <span>Cadence : {voice.cadenceLabel}</span>
                          </div>
                        </div>

                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            type="button"
                            onClick={() =>
                              onUseVoiceInTextStudio(
                                makeClonedVoiceSelection(voice.id)
                              )
                            }
                            className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-indigo-700 whitespace-nowrap"
                          >
                            <span>Utiliser</span>
                            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            onClick={() => onDeleteClonedVoice(voice.id)}
                            aria-label={`Supprimer ${voice.name}`}
                            className="flex h-8 w-8 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-500 transition-colors hover:border-red-200 hover:bg-red-50 hover:text-red-700"
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                        </div>
                      </div>

                      {/* Calibration fine-tuning controls */}
                      <div className="mt-4 grid grid-cols-1 gap-3 border-t border-slate-200 pt-3 sm:grid-cols-3">
                        <div>
                          <label
                            htmlFor={`base-${voice.id}`}
                            className="mb-1 block text-[11px] font-medium text-slate-600"
                          >
                            Timbre de base
                          </label>
                          <select
                            id={`base-${voice.id}`}
                            value={voice.baseVoiceName}
                            onChange={(e) =>
                              onUpdateClonedVoice({
                                ...voice,
                                baseVoiceName: e.target.value as BaseVoiceId,
                              })
                            }
                            className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-800"
                          >
                            {VOICE_PERSONAS.map((p) => (
                              <option key={p.id} value={p.id}>
                                {p.label}
                              </option>
                            ))}
                          </select>
                        </div>

                        <div>
                          <div className="mb-1 flex items-center justify-between text-[11px] font-medium text-slate-600">
                            <label htmlFor={`pitch-${voice.id}`}>
                              Hauteur (demi-tons)
                            </label>
                            <span className="font-mono tabular-nums text-slate-800">
                              {voice.pitchSemitones > 0
                                ? `+${voice.pitchSemitones}`
                                : voice.pitchSemitones}
                            </span>
                          </div>
                          <input
                            id={`pitch-${voice.id}`}
                            type="range"
                            min={-4}
                            max={4}
                            step={0.5}
                            value={voice.pitchSemitones}
                            onChange={(e) =>
                              onUpdateClonedVoice({
                                ...voice,
                                pitchSemitones: clampPitchSemitones(
                                  Number(e.target.value)
                                ),
                              })
                            }
                            className="w-full accent-blue-600"
                          />
                        </div>

                        <div>
                          <div className="mb-1 flex items-center justify-between text-[11px] font-medium text-slate-600">
                            <label htmlFor={`rate-${voice.id}`}>
                              Débit vocal
                            </label>
                            <span className="font-mono tabular-nums text-slate-800">
                              {voice.speakingRate.toFixed(2)}x
                            </span>
                          </div>
                          <input
                            id={`rate-${voice.id}`}
                            type="range"
                            min={0.85}
                            max={1.2}
                            step={0.05}
                            value={voice.speakingRate}
                            onChange={(e) =>
                              onUpdateClonedVoice({
                                ...voice,
                                speakingRate: clampSpeakingRate(
                                  Number(e.target.value)
                                ),
                              })
                            }
                            className="w-full accent-blue-600"
                          />
                        </div>
                      </div>

                      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                        <button
                          type="button"
                          disabled={isTesting || !testPhrase.trim()}
                          onClick={() => handleTestClonedVoice(voice)}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-blue-200 bg-blue-50 px-3 py-1.5 text-xs font-semibold text-blue-800 transition-colors hover:bg-blue-100 disabled:opacity-50"
                        >
                          {isTesting ? (
                            <>
                              <Loader2
                                className="h-3.5 w-3.5 animate-spin"
                                aria-hidden="true"
                              />
                              <span>Synthèse en cours…</span>
                            </>
                          ) : (
                            <>
                              <Volume2 className="h-3.5 w-3.5" aria-hidden="true" />
                              <span>Tester cette voix</span>
                            </>
                          )}
                        </button>
                      </div>

                      {testAudioUrl && (
                        <div className="mt-3">
                          <AudioPlayer
                            audioUrl={testAudioUrl}
                            label={`Aperçu · ${voice.name}`}
                            hasTextExport={false}
                            onDownloadWav={() =>
                              triggerUrlDownload(
                                testAudioUrl,
                                `voxtrad-clone-${voice.id}.wav`
                              )
                            }
                          />
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
};
