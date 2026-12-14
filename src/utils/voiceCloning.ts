import type { VoicePersona } from "./languages.ts";

export type BaseVoiceId = VoicePersona["id"];

export interface ClonedVoiceProfile {
  id: string;
  name: string;
  baseVoiceName: BaseVoiceId;
  voiceDesignPrompt: string;
  pitchSemitones: number;
  speakingRate: number;
  timbreSummary: string;
  pitchLabel: string;
  cadenceLabel: string;
  sampleDurationSeconds: number;
  createdAt: string;
  /** Transient session URL for playing back the recorded/uploaded sample */
  sampleAudioUrl?: string;
}

export const CLONED_VOICE_PREFIX = "clone:";
const STORAGE_KEY = "voxtrad_cloned_voices_v1";
const MAX_CLONED_VOICES = 12;

export const VALID_BASE_VOICES: readonly BaseVoiceId[] = [
  "Kore",
  "Zephyr",
  "Puck",
  "Charon",
  "Fenrir",
] as const;

export function normalizeBaseVoiceId(raw: string): BaseVoiceId {
  const match = VALID_BASE_VOICES.find(
    (v) => v.toLowerCase() === String(raw || "").trim().toLowerCase()
  );
  return match || "Kore";
}

export function clampPitchSemitones(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Number(Math.max(-4, Math.min(4, value)).toFixed(1));
}

export function clampSpeakingRate(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Number(Math.max(0.85, Math.min(1.2, value)).toFixed(2));
}

export function makeClonedVoiceSelection(id: string): string {
  return `${CLONED_VOICE_PREFIX}${id}`;
}

export function isClonedVoiceSelection(value: string): boolean {
  return typeof value === "string" && value.startsWith(CLONED_VOICE_PREFIX);
}

export function extractClonedVoiceId(value: string): string | null {
  if (!isClonedVoiceSelection(value)) return null;
  const id = value.slice(CLONED_VOICE_PREFIX.length).trim();
  return id || null;
}

export function resolveVoiceSelection(
  selection: string,
  clonedVoices: ClonedVoiceProfile[],
  baseStylePrompt: string
): {
  displayName: string;
  voiceName: BaseVoiceId;
  style: string;
  pitchSemitones: number;
  speakingRate: number;
  preferVoiceDesign: boolean;
  clonedVoice: ClonedVoiceProfile | null;
} {
  const cloneId = extractClonedVoiceId(selection);
  const matched = cloneId
    ? clonedVoices.find((v) => v.id === cloneId) || null
    : null;

  if (matched) {
    const combinedStyle = [
      matched.voiceDesignPrompt.trim(),
      baseStylePrompt ? `Delivery context: ${baseStylePrompt.trim()}` : "",
    ]
      .filter(Boolean)
      .join(". ");

    return {
      displayName: matched.name,
      voiceName: normalizeBaseVoiceId(matched.baseVoiceName),
      style: combinedStyle,
      pitchSemitones: clampPitchSemitones(matched.pitchSemitones),
      speakingRate: clampSpeakingRate(matched.speakingRate),
      preferVoiceDesign: true,
      clonedVoice: matched,
    };
  }

  const baseVoice = normalizeBaseVoiceId(selection);
  return {
    displayName: baseVoice,
    voiceName: baseVoice,
    style: baseStylePrompt,
    pitchSemitones: 0,
    speakingRate: 1,
    preferVoiceDesign: false,
    clonedVoice: null,
  };
}

/**
 * Builds an FFmpeg audio filter chain that adjusts pitch (via sample-rate shift + atempo compensation)
 * and final speaking rate at 24 kHz so synthesized voice-over matches the cloned speaker's vocal profile.
 */
export function buildFfmpegVoiceCalibrationFilter(
  pitchSemitones: number,
  speakingRate: number
): string | null {
  const pitch = clampPitchSemitones(pitchSemitones);
  const rate = clampSpeakingRate(speakingRate);
  const needsPitch = Math.abs(pitch) >= 0.2;
  const needsRate = Math.abs(rate - 1) >= 0.03;

  if (!needsPitch && !needsRate) return null;

  const filters: string[] = [];
  let tempoCompensation = rate;

  if (needsPitch) {
    const pitchRatio = Math.pow(2, pitch / 12);
    const shiftedRate = Math.round(24000 * pitchRatio);
    filters.push(`asetrate=${shiftedRate}`, "aresample=24000");
    tempoCompensation = rate / pitchRatio;
  }

  // FFmpeg atempo supports [0.5, 2.0]; our clamped range easily stays inside [0.65, 1.55]
  const safeTempo = Number(
    Math.max(0.55, Math.min(1.85, tempoCompensation)).toFixed(4)
  );
  if (Math.abs(safeTempo - 1) >= 0.02) {
    filters.push(`atempo=${safeTempo}`);
  }

  return filters.length > 0 ? filters.join(",") : null;
}

export function loadClonedVoicesFromStorage(): ClonedVoiceProfile[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is ClonedVoiceProfile =>
          Boolean(
            item &&
              typeof item.id === "string" &&
              typeof item.name === "string" &&
              typeof item.voiceDesignPrompt === "string"
          )
      )
      .map((item) => ({
        ...item,
        baseVoiceName: normalizeBaseVoiceId(item.baseVoiceName),
        pitchSemitones: clampPitchSemitones(item.pitchSemitones),
        speakingRate: clampSpeakingRate(item.speakingRate),
      }));
  } catch {
    return [];
  }
}

export function saveClonedVoicesToStorage(voices: ClonedVoiceProfile[]): void {
  if (typeof window === "undefined") return;
  try {
    const serializable = voices.slice(0, MAX_CLONED_VOICES).map((v) => {
      const { sampleAudioUrl: _omit, ...rest } = v;
      return rest;
    });
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(serializable));
  } catch {
    // Ignore storage quota errors gracefully
  }
}

export const VOICE_CLONE_SAMPLE_SCRIPTS = [
  {
    id: "fr-studio",
    title: "Script FR · Présentation (10 s)",
    text: "Bonjour et bienvenue. Je réalise ce test vocal afin de capturer mon timbre naturel, mon rythme d'élocution et l'intonation de ma voix pour mes futurs doublages multilingues.",
  },
  {
    id: "fr-narration",
    title: "Script FR · Narration posée",
    text: "Chaque mot compte lorsque l'on raconte une histoire. Avec une voix claire, posée et chaleureuse, il devient possible de partager un message dans n'importe quelle langue tout en gardant sa propre identité sonore.",
  },
] as const;
