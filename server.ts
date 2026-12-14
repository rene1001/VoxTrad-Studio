import "dotenv/config";
import { execFile } from "child_process";
import crypto from "crypto";
import express from "express";
import fs from "fs";
import http from "http";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { promisify } from "util";
import { WebSocket, WebSocketServer } from "ws";
import {
  GoogleGenAI,
  type LiveServerMessage,
  Modality,
  ThinkingLevel,
  Type,
} from "@google/genai";
import { unpackBinaryPayload } from "./src/utils/binaryPayload.ts";
import {
  MODE_SEO_MAP,
  modeFromPathname,
  OG_BANNER_PATH,
} from "./src/utils/seo.ts";
import {
  extractFacebookMetadataFromHtml,
  isAllowedFacebookCdnUrl,
  parseTimedTextCues,
  parseVideoUrl,
  type TimedCue,
} from "./src/utils/videoPlatforms.ts";
import {
  assembleTimedPcmTracksToWav,
  type BasicTimedCue,
  mergeTimedCuesIntoBlocks,
  parseWavPcm24k,
  splitBlockIntoSynchronizedCues,
  type SynchronizedCue,
} from "./src/utils/videoSync.ts";
import {
  extractYtCaptionTracks,
  parseTimedTextXml,
  parseYouTubeUrl,
} from "./src/utils/youtube.ts";
import {
  buildFfmpegVoiceCalibrationFilter,
  clampPitchSemitones,
  clampSpeakingRate,
  normalizeBaseVoiceId,
} from "./src/utils/voiceCloning.ts";

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function readCliFlag(flagName: string): string | undefined {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === flagName && i + 1 < args.length) {
      return args[i + 1];
    }
    if (arg.startsWith(`${flagName}=`)) {
      return arg.slice(flagName.length + 1);
    }
  }
  return undefined;
}

function resolveListenPort(): number {
  const cliPort = Number(readCliFlag("--port"));
  if (Number.isFinite(cliPort) && cliPort > 0) {
    return cliPort;
  }
  const envPort = Number(process.env.PORT || 0);
  const nginxPort = Number(process.env.NGINX_PORT || 0);
  const defaultAppPort = Number(process.env.DEFAULT_APP_PORT || 0);
  if (
    nginxPort > 0 &&
    envPort === nginxPort &&
    Number.isFinite(defaultAppPort) &&
    defaultAppPort > 0
  ) {
    return defaultAppPort;
  }
  if (Number.isFinite(envPort) && envPort > 0) {
    return envPort;
  }
  return 3000;
}

const PORT = resolveListenPort();
const HOST = readCliFlag("--host") || "0.0.0.0";
const isProduction = process.env.NODE_ENV === "production";

let cachedClients: {
  apiKey: string;
  ai: GoogleGenAI;
  ttsAi: GoogleGenAI;
  liveAi: GoogleGenAI;
} | null = null;

function getGeminiClients() {
  const apiKey = (process.env.GEMINI_API_KEY || "").trim();
  if (!apiKey) {
    throw new Error(
      "Clé API Gemini manquante. Configurez GEMINI_API_KEY dans Settings > Secrets."
    );
  }
  if (cachedClients && cachedClients.apiKey === apiKey) {
    return cachedClients;
  }
  const commonHttpOptions = {
    headers: {
      "User-Agent": "aistudio-build",
    },
  };
  cachedClients = {
    apiKey,
    ai: new GoogleGenAI({
      apiKey,
      httpOptions: commonHttpOptions,
    }),
    ttsAi: new GoogleGenAI({
      apiKey,
      apiVersion: "v1beta",
      httpOptions: commonHttpOptions,
    }),
    // Live API (BidiGenerateContent) requires v1beta (SDK 3.x defaults to v1).
    liveAi: new GoogleGenAI({
      apiKey,
      apiVersion: "v1beta",
      httpOptions: commonHttpOptions,
    }),
  };
  return cachedClients;
}

interface TranslationResult {
  translatedText: string;
  detectedSourceLanguage: string;
}

const TONE_DIRECTIVES: Record<string, string> = {
  neutral: "faithful, natural, and idiomatic",
  narrative: "fluid, literary, and engaging for voice-over narration",
  documentary: "clear, measured, and authoritative documentary narration",
  conversational: "warm, everyday, and natural spoken phrasing",
  news: "concise, crisp, and professional broadcast journalism",
};

function isQuotaError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes("429") || msg.includes("RESOURCE_EXHAUSTED");
}

function isDailyQuotaError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    isQuotaError(err) &&
    (msg.includes("PerDay") ||
      msg.includes("FreeTier") ||
      msg.includes("retryDelay"))
  );
}

function isOverloadedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes("503") || msg.includes("UNAVAILABLE");
}

function getHttpStatusForError(err: unknown): number {
  if (isQuotaError(err)) return 429;
  // Never emit 403/502/503/504 to the reverse proxy because nginx
  // proxy_intercept_errors replaces those statuses with HTML error pages.
  return 500;
}

async function withRetry<T>(
  fn: () => Promise<T>,
  maxAttempts = 3
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (isDailyQuotaError(err)) {
        throw err;
      }
      const rawMsg = err instanceof Error ? err.message : String(err);
      const isTransient =
        rawMsg.includes("503") ||
        rawMsg.includes("UNAVAILABLE") ||
        rawMsg.includes("429") ||
        rawMsg.includes("RESOURCE_EXHAUSTED") ||
        rawMsg.includes("ECONNRESET") ||
        rawMsg.includes("ETIMEDOUT");
      if (!isTransient || attempt === maxAttempts) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, attempt * 800));
    }
  }
  throw lastError;
}

const TEXT_MODEL_CHAIN = ["gemini-4-hydrogen", "gemini-3.1-flash-lite"] as const;

async function translateTextWithGemini(params: {
  text: string;
  sourceLanguage: string;
  targetLanguageLabel: string;
  targetLanguageCode: string;
  tone?: string;
}): Promise<TranslationResult> {
  const { ai } = getGeminiClients();
  const toneGuide =
    TONE_DIRECTIVES[params.tone || "narrative"] || TONE_DIRECTIVES.narrative;
  const sourceDirective =
    params.sourceLanguage === "auto"
      ? "Detect the source language automatically."
      : `The source language is ${params.sourceLanguage}.`;

  let response;
  let lastErr: unknown;
  for (const model of TEXT_MODEL_CHAIN) {
    try {
      response = await withRetry(() =>
        ai.models.generateContent({
          model,
          contents: [
            {
              role: "user",
              parts: [
                {
                  text: [
                    `Translate the following text into ${params.targetLanguageLabel} (${params.targetLanguageCode}).`,
                    sourceDirective,
                    `Register and phrasing: ${toneGuide}.`,
                    "Preserve punctuation, paragraph breaks, and intended emotional pacing so it reads smoothly as a voice-over script.",
                    "Return only the JSON object.",
                    "",
                    "TEXT TO TRANSLATE:",
                    params.text,
                  ].join("\n"),
                },
              ],
            },
          ],
          config: {
            systemInstruction:
              "You are an expert localization translator and voice-over script adapter. Return accurate, natural translations formatted strictly according to the JSON schema without commentary.",
            ...(model === "gemini-4-hydrogen"
              ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
              : {}),
            responseMimeType: "application/json",
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                translatedText: {
                  type: Type.STRING,
                  description:
                    "The complete translated text ready for voice-over.",
                },
                detectedSourceLanguage: {
                  type: Type.STRING,
                  description:
                    "Name of the detected or provided source language (in French, e.g. Français, Anglais, Espagnol).",
                },
              },
              required: ["translatedText", "detectedSourceLanguage"],
            },
          },
        })
      );
      break;
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      if (isOverloadedError(err) || isQuotaError(err) || msg.includes("404")) {
        continue;
      }
      throw err;
    }
  }

  if (!response) {
    throw lastErr;
  }

  const raw = (response.text ?? "{}").trim();
  const parsed = JSON.parse(raw) as Partial<TranslationResult>;
  if (!parsed.translatedText) {
    throw new Error("La traduction retournée est vide.");
  }
  return {
    translatedText: parsed.translatedText.trim(),
    detectedSourceLanguage: parsed.detectedSourceLanguage || "Détectée",
  };
}

function extractErrorMessage(err: unknown): string {
  let raw = "Une erreur inattendue est survenue côté serveur.";
  if (err instanceof Error) {
    raw = err.message;
  } else if (typeof err === "string") {
    raw = err;
  } else if (err && typeof err === "object") {
    const maybeEvent = err as {
      message?: unknown;
      error?: unknown;
      reason?: unknown;
    };
    if (typeof maybeEvent.message === "string" && maybeEvent.message) {
      raw = maybeEvent.message;
    } else if (maybeEvent.error instanceof Error) {
      raw = maybeEvent.error.message;
    } else if (typeof maybeEvent.error === "string" && maybeEvent.error) {
      raw = maybeEvent.error;
    } else if (typeof maybeEvent.reason === "string" && maybeEvent.reason) {
      raw = maybeEvent.reason;
    }
  }

  // Parse JSON-formatted API errors cleanly (handles both "{...}" and "ApiError: {...}")
  let detail = raw;
  const jsonStart = raw.indexOf("{");
  if (jsonStart !== -1) {
    try {
      const parsed = JSON.parse(raw.slice(jsonStart)) as {
        error?: { code?: number; message?: string; status?: string };
        message?: string;
      };
      if (parsed.error?.code === 503 || parsed.error?.status === "UNAVAILABLE") {
        return "Le modèle est momentanément très sollicité (503). Veuillez réessayer dans quelques secondes.";
      }
      if (
        parsed.error?.code === 429 ||
        parsed.error?.status === "RESOURCE_EXHAUSTED"
      ) {
        return "Quota gratuit quotidien de synthèse vocale atteint (429). Patientez avant de réessayer ou activez une clé API facturée dans Settings > Secrets.";
      }
      if (parsed.error?.code === 400 || parsed.error?.code === 403) {
        return "Clé API Gemini invalide ou autorisation insuffisante. Vérifiez GEMINI_API_KEY dans Settings > Secrets.";
      }
      detail = parsed.error?.message || parsed.message || raw;
    } catch {
      // keep raw
    }
  }

  if (detail.includes("503") || detail.includes("UNAVAILABLE")) {
    return "Le service est momentanément surchargé. Veuillez réessayer dans quelques secondes.";
  }
  if (detail.includes("429") || detail.includes("RESOURCE_EXHAUSTED")) {
    return "Quota gratuit quotidien de synthèse vocale atteint (429). Patientez avant de réessayer ou activez une clé API facturée dans Settings > Secrets.";
  }
  return detail;
}

const TTS_MODEL_CHAIN = [
  "gemini-3.8-flash-lite-tts",
  "gemini-3.8-flash-tts",
] as const;

const VOICE_DESIGN_MODEL_CHAIN = [
  "gemini-3.8-flash-tts",
  "gemini-3.8-flash-lite-tts",
] as const;

async function applyVoiceCalibrationIfNeeded(
  base64Wav: string,
  pitchSemitones = 0,
  speakingRate = 1
): Promise<string> {
  const filter = buildFfmpegVoiceCalibrationFilter(pitchSemitones, speakingRate);
  if (!filter) return base64Wav;

  const id = crypto.randomUUID();
  const inPath = path.join(os.tmpdir(), `voxtrad-calib-in-${id}.wav`);
  const outPath = path.join(os.tmpdir(), `voxtrad-calib-out-${id}.wav`);
  try {
    await fs.promises.writeFile(inPath, Buffer.from(base64Wav, "base64"));
    await execFileAsync("ffmpeg", [
      "-y",
      "-i",
      inPath,
      "-af",
      filter,
      "-ar",
      "24000",
      "-ac",
      "1",
      "-c:a",
      "pcm_s16le",
      outPath,
    ]);
    const outBuf = await fs.promises.readFile(outPath);
    return outBuf.toString("base64");
  } catch (err) {
    console.warn(
      "Voice calibration ffmpeg fallback to raw TTS:",
      err instanceof Error ? err.message : String(err)
    );
    return base64Wav;
  } finally {
    fs.promises.unlink(inPath).catch(() => {});
    fs.promises.unlink(outPath).catch(() => {});
  }
}

async function synthesizeTtsWav(params: {
  text: string;
  voiceName: string;
  style: string;
  pitchSemitones?: number;
  speakingRate?: number;
  preferVoiceDesign?: boolean;
}): Promise<string | undefined> {
  const { ttsAi } = getGeminiClients();
  const chain = params.preferVoiceDesign
    ? VOICE_DESIGN_MODEL_CHAIN
    : TTS_MODEL_CHAIN;
  const safeVoice = normalizeBaseVoiceId(params.voiceName);
  let lastError: unknown;
  for (const model of chain) {
    try {
      const response = await withRetry(() =>
        ttsAi.models.generateContent({
          model,
          contents: [
            {
              role: "user",
              parts: [
                {
                  text: params.text.trim(),
                  speechMetadata: {
                    style: String(
                      params.style || "Clear, natural studio narrator"
                    ),
                  },
                },
              ],
            },
          ],
          config: {
            responseModalities: ["AUDIO"],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: safeVoice },
              },
            },
          },
        })
      );
      const data =
        response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
      if (data) {
        return await applyVoiceCalibrationIfNeeded(
          data,
          params.pitchSemitones,
          params.speakingRate
        );
      }
    } catch (err) {
      lastError = err;
      const msg = err instanceof Error ? err.message : String(err);
      if (
        isQuotaError(err) ||
        msg.includes("404") ||
        msg.includes("NOT_FOUND")
      ) {
        continue;
      }
      throw err;
    }
  }
  if (lastError) throw lastError;
  return undefined;
}

async function openTtsStreamWithFallback(params: {
  text: string;
  voiceName: string;
  style: string;
  preferVoiceDesign?: boolean;
}) {
  const { ttsAi } = getGeminiClients();
  const chain = params.preferVoiceDesign
    ? VOICE_DESIGN_MODEL_CHAIN
    : TTS_MODEL_CHAIN;
  const safeVoice = normalizeBaseVoiceId(params.voiceName);
  let lastError: unknown;
  for (const model of chain) {
    try {
      return await ttsAi.models.generateContentStream({
        model,
        contents: [
          {
            role: "user",
            parts: [
              {
                text: params.text.trim(),
                speechMetadata: {
                  style: String(
                    params.style || "Clear, natural studio narrator"
                  ),
                },
              },
            ],
          },
        ],
        config: {
          responseModalities: ["AUDIO"],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: safeVoice },
            },
          },
        },
      });
    } catch (err) {
      lastError = err;
      const msg = err instanceof Error ? err.message : String(err);
      if (
        isQuotaError(err) ||
        msg.includes("404") ||
        msg.includes("NOT_FOUND")
      ) {
        continue;
      }
      throw err;
    }
  }
  throw lastError;
}

async function transcribeAudioWithFallback(
  audioBase64: string,
  mimeType: string,
  instruction: string
): Promise<string> {
  const { ai, liveAi } = getGeminiClients();
  const audioParts = [
    {
      inlineData: {
        mimeType,
        data: audioBase64,
      },
    },
    { text: instruction },
  ];

  const candidates: Array<{
    client: GoogleGenAI;
    model: string;
    thinking?: boolean;
  }> = [
    { client: liveAi, model: "gemini-3.5-transcribe" },
    { client: ai, model: "gemini-4-hydrogen", thinking: true },
    { client: ai, model: "gemini-3.1-flash-lite" },
  ];

  let lastErr: unknown;
  for (const candidate of candidates) {
    try {
      const response = await withRetry(() =>
        candidate.client.models.generateContent({
          model: candidate.model,
          contents: { parts: audioParts },
          ...(candidate.thinking
            ? { config: { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } } }
            : {}),
        })
      );
      return (response.text ?? "").trim();
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      if (
        isOverloadedError(err) ||
        isQuotaError(err) ||
        msg.includes("404") ||
        msg.includes("NOT_FOUND")
      ) {
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

async function transcribeAudioWithCuesFallback(
  audioBase64: string,
  mimeType: string
): Promise<{ transcript: string; cues: BasicTimedCue[] }> {
  const { ai } = getGeminiClients();
  const audioParts = [
    {
      inlineData: {
        mimeType,
        data: audioBase64,
      },
    },
    {
      text: [
        "Listen carefully to the spoken audio track and transcribe every spoken phrase accurately in its original language.",
        "Provide exact startSec and endSec timestamps (in seconds) matching when each phrase begins and ends in the audio, preserving any intro silence or mid-audio pauses.",
        "Return only the JSON object.",
      ].join("\n"),
    },
  ];

  for (const model of TEXT_MODEL_CHAIN) {
    try {
      const response = await withRetry(() =>
        ai.models.generateContent({
          model,
          contents: { parts: audioParts },
          config: {
            ...(model === "gemini-4-hydrogen"
              ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
              : {}),
            responseMimeType: "application/json",
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                fullTranscript: {
                  type: Type.STRING,
                  description: "Complete verbatim transcript.",
                },
                cues: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      startSec: { type: Type.NUMBER },
                      endSec: { type: Type.NUMBER },
                      text: { type: Type.STRING },
                    },
                    required: ["startSec", "endSec", "text"],
                  },
                },
              },
              required: ["fullTranscript", "cues"],
            },
          },
        })
      );
      const parsed = JSON.parse((response.text ?? "{}").trim()) as {
        fullTranscript?: string;
        cues?: Array<{ startSec?: number; endSec?: number; text?: string }>;
      };
      const cues: BasicTimedCue[] = (parsed.cues || [])
        .map((c) => ({
          startSec: Math.max(0, Number(c.startSec) || 0),
          endSec: Math.max(0, Number(c.endSec) || 0),
          text: String(c.text || "").trim(),
        }))
        .filter((c) => c.text.length > 0 && c.endSec > c.startSec);
      const transcript =
        parsed.fullTranscript?.trim() || cues.map((c) => c.text).join(" ");
      if (transcript && cues.length > 0) {
        return { transcript, cues };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (
        isOverloadedError(err) ||
        isQuotaError(err) ||
        msg.includes("404") ||
        msg.includes("NOT_FOUND")
      ) {
        continue;
      }
      // Fall through to plain transcription fallback below
      break;
    }
  }

  const plainTranscript = await transcribeAudioWithFallback(
    audioBase64,
    mimeType,
    "Transcribe all spoken narration and dialogue from this audio track accurately in its original language. Return only the spoken text."
  );
  return { transcript: plainTranscript, cues: [] };
}

async function translateCuesWithGemini(params: {
  blocks: BasicTimedCue[];
  targetLanguageLabel: string;
  targetLanguageCode: string;
  tone?: string;
}): Promise<{
  detectedSourceLanguage: string;
  translatedBlocks: BasicTimedCue[];
  translatedText: string;
}> {
  const { ai } = getGeminiClients();
  const toneGuide =
    TONE_DIRECTIVES[params.tone || "narrative"] || TONE_DIRECTIVES.narrative;

  const numberedInput = params.blocks.map((b, idx) => ({
    index: idx,
    startSec: b.startSec,
    endSec: b.endSec,
    text: b.text,
  }));

  let response;
  let lastErr: unknown;
  for (const model of TEXT_MODEL_CHAIN) {
    try {
      response = await withRetry(() =>
        ai.models.generateContent({
          model,
          contents: [
            {
              role: "user",
              parts: [
                {
                  text: [
                    `Translate each numbered video caption segment below into ${params.targetLanguageLabel} (${params.targetLanguageCode}).`,
                    `Register and phrasing: ${toneGuide}.`,
                    "CRITICAL: Preserve a strict 1-to-1 correspondence with the exact `index` values. Keep each translated segment concise and naturally paced so the dubbed voice matches the original segment's spoken duration and timing window.",
                    "Return only the JSON object.",
                    "",
                    "SEGMENTS:",
                    JSON.stringify(numberedInput),
                  ].join("\n"),
                },
              ],
            },
          ],
          config: {
            systemInstruction:
              "You are an expert dubbing translator. Return natural, lip-sync-friendly translations for every indexed segment strictly following the JSON schema.",
            ...(model === "gemini-4-hydrogen"
              ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
              : {}),
            responseMimeType: "application/json",
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                detectedSourceLanguage: {
                  type: Type.STRING,
                  description:
                    "Name of the detected source language in French (e.g. Français, Anglais, Espagnol).",
                },
                segments: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      index: { type: Type.INTEGER },
                      translatedText: { type: Type.STRING },
                    },
                    required: ["index", "translatedText"],
                  },
                },
              },
              required: ["detectedSourceLanguage", "segments"],
            },
          },
        })
      );
      break;
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      if (isOverloadedError(err) || isQuotaError(err) || msg.includes("404")) {
        continue;
      }
      throw err;
    }
  }

  if (!response) {
    throw lastErr;
  }

  const parsed = JSON.parse((response.text ?? "{}").trim()) as {
    detectedSourceLanguage?: string;
    segments?: Array<{ index?: number; translatedText?: string }>;
  };
  const byIndex = new Map<number, string>();
  for (const seg of parsed.segments || []) {
    if (typeof seg.index === "number" && typeof seg.translatedText === "string") {
      byIndex.set(seg.index, seg.translatedText.trim());
    }
  }

  const translatedBlocks: BasicTimedCue[] = params.blocks.map((block, idx) => ({
    startSec: block.startSec,
    endSec: block.endSec,
    text: byIndex.get(idx) || block.text,
  }));

  return {
    detectedSourceLanguage: parsed.detectedSourceLanguage || "Détectée",
    translatedBlocks,
    translatedText: translatedBlocks.map((b) => b.text).join(" "),
  };
}

async function normalizeAndFitWavSegment24k(
  base64Wav: string,
  targetWindowSec: number | null
): Promise<{ pcmSamples: Buffer; durationSec: number }> {
  const rawBuf = Buffer.from(base64Wav, "base64");
  let parsed = parseWavPcm24k(rawBuf);

  const needsResample =
    parsed.sampleRate !== 24000 ||
    parsed.numChannels !== 1 ||
    parsed.bitsPerSample !== 16;

  let tempo = 1;
  if (
    targetWindowSec !== null &&
    targetWindowSec >= 0.65 &&
    parsed.durationSec > targetWindowSec + 0.08
  ) {
    tempo = Math.min(1.38, Math.max(1.0, parsed.durationSec / targetWindowSec));
  }

  if (!needsResample && tempo <= 1.03) {
    return { pcmSamples: parsed.pcmSamples, durationSec: parsed.durationSec };
  }

  const id = crypto.randomUUID();
  const inPath = path.join(os.tmpdir(), `voxtrad-seg-in-${id}.wav`);
  const outPath = path.join(os.tmpdir(), `voxtrad-seg-out-${id}.wav`);
  try {
    await fs.promises.writeFile(inPath, rawBuf);
    const args = ["-y", "-i", inPath];
    if (tempo > 1.03) {
      args.push("-af", `atempo=${tempo.toFixed(3)}`);
    }
    args.push("-ar", "24000", "-ac", "1", "-c:a", "pcm_s16le", outPath);
    await execFileAsync("ffmpeg", args);
    const outBuf = await fs.promises.readFile(outPath);
    parsed = parseWavPcm24k(outBuf);
    return { pcmSamples: parsed.pcmSamples, durationSec: parsed.durationSec };
  } catch (err) {
    console.warn(
      "Segment tempo fit fallback to original WAV:",
      err instanceof Error ? err.message : String(err)
    );
    return { pcmSamples: parsed.pcmSamples, durationSec: parsed.durationSec };
  } finally {
    fs.promises.unlink(inPath).catch(() => {});
    fs.promises.unlink(outPath).catch(() => {});
  }
}

const GA_MEASUREMENT_ID_PATTERN = /^G-[A-Z0-9]{4,20}$/i;

function resolvePublicBaseUrl(req: express.Request): string {
  const configured = (process.env.APP_URL || "").trim().replace(/\/+$/, "");
  if (configured && configured !== "MY_APP_URL" && /^https?:\/\//i.test(configured)) {
    return configured;
  }
  const rawProto = req.get("x-forwarded-proto") || req.protocol || "http";
  const proto = rawProto.split(",")[0].trim();
  const rawHost =
    req.get("x-forwarded-host") || req.get("host") || `localhost:${PORT}`;
  const host = rawHost.split(",")[0].trim();
  return `${proto}://${host}`;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: "25mb" }));

  app.get("/api/health", (_req, res) => {
    res.json({ ok: true, hasApiKey: Boolean(process.env.GEMINI_API_KEY) });
  });

  app.get("/api/public-config", (_req, res) => {
    const rawId = (
      process.env.VITE_GA_MEASUREMENT_ID ||
      process.env.GA_MEASUREMENT_ID ||
      ""
    ).trim();
    const gaMeasurementId = GA_MEASUREMENT_ID_PATTERN.test(rawId)
      ? rawId.toUpperCase()
      : null;
    res.setHeader("Cache-Control", "no-store");
    res.json({ gaMeasurementId });
  });

  app.get("/robots.txt", (req, res) => {
    const baseUrl = resolvePublicBaseUrl(req);
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.send(
      [
        "User-agent: *",
        "Allow: /",
        "Disallow: /api/",
        "Disallow: /historique",
        "",
        `Sitemap: ${baseUrl}/sitemap.xml`,
        "",
      ].join("\n")
    );
  });

  app.get("/sitemap.xml", (req, res) => {
    const baseUrl = resolvePublicBaseUrl(req);
    const lastMod = new Date().toISOString().slice(0, 10);
    const publicRoutes = [
      { path: MODE_SEO_MAP.text.path, priority: "1.0" },
      { path: MODE_SEO_MAP.live.path, priority: "0.9" },
      { path: MODE_SEO_MAP.audio.path, priority: "0.9" },
      { path: MODE_SEO_MAP.youtube.path, priority: "0.9" },
      { path: MODE_SEO_MAP["voice-clone"].path, priority: "0.9" },
    ];
    const urlEntries = publicRoutes
      .map(
        (route) => `  <url>
    <loc>${escapeXml(`${baseUrl}${route.path}`)}</loc>
    <lastmod>${lastMod}</lastmod>
    <changefreq>weekly</changefreq>
    <priority>${route.priority}</priority>
  </url>`
      )
      .join("\n");

    res.setHeader("Content-Type", "application/xml; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.send(
      `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urlEntries}\n</urlset>\n`
    );
  });

  app.get("/googleb971aa6139eaafcf.html", (_req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.send("google-site-verification: googleb971aa6139eaafcf.html");
  });

  app.post("/api/translate", async (req, res) => {
    try {
      const { text, sourceLanguage = "auto", targetLanguageLabel, targetLanguageCode, tone } =
        req.body ?? {};
      if (typeof text !== "string" || !text.trim()) {
        res.status(400).json({ error: "Veuillez saisir un texte à traduire." });
        return;
      }
      if (!targetLanguageCode || !targetLanguageLabel) {
        res.status(400).json({ error: "Langue cible requise." });
        return;
      }

      const result = await translateTextWithGemini({
        text: text.trim(),
        sourceLanguage,
        targetLanguageLabel,
        targetLanguageCode,
        tone,
      });

      res.json(result);
    } catch (err) {
      const status = getHttpStatusForError(err);
      const message = extractErrorMessage(err);
      if (isOverloadedError(err) || status === 429) {
        console.warn("Translate temporary capacity limit:", message);
      } else {
        console.error("Translate error:", message);
      }
      res.status(status).json({ error: message });
    }
  });

  app.post("/api/voice-clone/analyze", async (req, res) => {
    try {
      const { ai } = getGeminiClients();
      const { audioBase64, mimeType = "audio/webm" } = req.body ?? {};
      if (typeof audioBase64 !== "string" || !audioBase64.trim()) {
        res.status(400).json({
          error:
            "Enregistrez ou importez un court extrait vocal avant de lancer le clonage.",
        });
        return;
      }

      const audioPart = {
        inlineData: {
          mimeType: String(mimeType || "audio/webm"),
          data: audioBase64.trim(),
        },
      };

      const analysisPrompt = [
        "Listen closely to the speaker's voice in this audio sample and build a detailed voice cloning acoustic profile.",
        "1. Select the single closest base voice among: Kore (clear, poised medium-high), Zephyr (bright, fluid), Puck (energetic, expressive medium), Charon (deep, calm baritone), Fenrir (warm, assertive chest resonance).",
        "2. Write a rich English Voice Design directive (`voiceDesignPrompt`, 25-45 words) describing exact pitch register, vocal weight, chest/head resonance, articulation, breathiness, warmth, intonation curve, and speaking cadence so a Voice Design TTS engine mimics this speaker faithfully.",
        "3. Estimate `pitchSemitones` (-4.0 to +4.0) to fine-tune the chosen base voice closer to the speaker's fundamental pitch.",
        "4. Estimate `speakingRate` (0.85 to 1.20) matching the speaker's natural rhythm.",
        "5. Provide concise French UI descriptions (`timbreSummary`, `pitchLabel`, `cadenceLabel`) and a verbatim `transcriptPreview` of the spoken sample.",
      ].join("\n");

      let response;
      let lastErr: unknown;
      for (const model of TEXT_MODEL_CHAIN) {
        try {
          response = await withRetry(() =>
            ai.models.generateContent({
              model,
              contents: { parts: [audioPart, { text: analysisPrompt }] },
              config: {
                systemInstruction:
                  "You are an expert acoustic voice engineer. Analyze the actual vocal characteristics in the audio recording and return strictly valid JSON.",
                ...(model === "gemini-4-hydrogen"
                  ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
                  : {}),
                responseMimeType: "application/json",
                responseSchema: {
                  type: Type.OBJECT,
                  properties: {
                    baseVoiceName: {
                      type: Type.STRING,
                      description:
                        "One of: Kore, Zephyr, Puck, Charon, Fenrir",
                    },
                    voiceDesignPrompt: {
                      type: Type.STRING,
                      description:
                        "Detailed English Voice Design instruction describing pitch, resonance, cadence, warmth, and articulation.",
                    },
                    pitchSemitones: {
                      type: Type.NUMBER,
                      description: "Fine pitch adjustment between -4 and +4",
                    },
                    speakingRate: {
                      type: Type.NUMBER,
                      description: "Natural speaking rate between 0.85 and 1.20",
                    },
                    timbreSummary: {
                      type: Type.STRING,
                      description:
                        "Concise French description of the voice timbre (1 sentence).",
                    },
                    pitchLabel: {
                      type: Type.STRING,
                      description:
                        "Short French vocal register label (e.g. Grave, Médium-grave, Médium, Clair).",
                    },
                    cadenceLabel: {
                      type: Type.STRING,
                      description:
                        "Short French rhythm label (e.g. Posée, Modérée, Dynamique).",
                    },
                    transcriptPreview: {
                      type: Type.STRING,
                      description:
                        "Short verbatim transcript of what the speaker said in the sample.",
                    },
                  },
                  required: [
                    "baseVoiceName",
                    "voiceDesignPrompt",
                    "pitchSemitones",
                    "speakingRate",
                    "timbreSummary",
                    "pitchLabel",
                    "cadenceLabel",
                  ],
                },
              },
            })
          );
          break;
        } catch (err) {
          lastErr = err;
          const msg = err instanceof Error ? err.message : String(err);
          if (isOverloadedError(err) || isQuotaError(err) || msg.includes("404")) {
            continue;
          }
          throw err;
        }
      }

      if (!response) {
        throw lastErr;
      }

      const parsed = JSON.parse((response.text ?? "{}").trim()) as {
        baseVoiceName?: string;
        voiceDesignPrompt?: string;
        pitchSemitones?: number;
        speakingRate?: number;
        timbreSummary?: string;
        pitchLabel?: string;
        cadenceLabel?: string;
        transcriptPreview?: string;
      };

      res.json({
        baseVoiceName: normalizeBaseVoiceId(parsed.baseVoiceName || "Kore"),
        voiceDesignPrompt:
          parsed.voiceDesignPrompt?.trim() ||
          "Warm, articulate, natural studio voice matching the speaker's balanced cadence and clear diction",
        pitchSemitones: clampPitchSemitones(Number(parsed.pitchSemitones ?? 0)),
        speakingRate: clampSpeakingRate(Number(parsed.speakingRate ?? 1)),
        timbreSummary:
          parsed.timbreSummary?.trim() ||
          "Timbre naturel équilibré avec diction claire",
        pitchLabel: parsed.pitchLabel?.trim() || "Médium",
        cadenceLabel: parsed.cadenceLabel?.trim() || "Modérée",
        transcriptPreview: parsed.transcriptPreview?.trim() || "",
      });
    } catch (err) {
      const status = getHttpStatusForError(err);
      const message = extractErrorMessage(err);
      if (status === 429) {
        console.warn("Voice clone analyze quota limit:", message);
      } else {
        console.error("Voice clone analyze error:", message);
      }
      res.status(status).json({ error: message });
    }
  });

  app.post("/api/tts", async (req, res) => {
    try {
      getGeminiClients();
      const {
        text,
        voiceName = "Kore",
        style = "Clear, warm studio voice-over narrator",
        pitchSemitones = 0,
        speakingRate = 1,
        preferVoiceDesign = false,
      } = req.body ?? {};

      if (typeof text !== "string" || !text.trim()) {
        res.status(400).json({ error: "Texte requis pour générer la voix off." });
        return;
      }

      const base64Audio = await synthesizeTtsWav({
        text: text.trim(),
        voiceName: String(voiceName),
        style: String(style),
        pitchSemitones: Number(pitchSemitones),
        speakingRate: Number(speakingRate),
        preferVoiceDesign: Boolean(preferVoiceDesign),
      });

      if (!base64Audio) {
        throw new Error("Aucun flux audio n'a été généré par le modèle TTS.");
      }

      res.json({
        audioBase64: base64Audio,
        mimeType: "audio/wav",
      });
    } catch (err) {
      const status = getHttpStatusForError(err);
      const message = extractErrorMessage(err);
      if (status === 429) {
        console.warn("TTS quota limit reached:", message);
      } else {
        console.error("TTS error:", message);
      }
      res.status(status).json({ error: message });
    }
  });

  app.post("/api/tts/stream", async (req, res) => {
    try {
      getGeminiClients();
      const {
        text,
        voiceName = "Kore",
        style = "Clear, warm studio voice-over narrator",
        preferVoiceDesign = false,
      } = req.body ?? {};

      if (typeof text !== "string" || !text.trim()) {
        res.status(400).json({ error: "Texte requis pour le streaming vocal." });
        return;
      }

      const responseStream = await openTtsStreamWithFallback({
        text: text.trim(),
        voiceName: String(voiceName),
        style: String(style),
        preferVoiceDesign: Boolean(preferVoiceDesign),
      });

      res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("Connection", "keep-alive");

      for await (const chunk of responseStream) {
        const data = chunk.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
        if (data) {
          res.write(`data: ${JSON.stringify({ audio: data })}\n\n`);
        }
      }

      res.write(`data: ${JSON.stringify({ done: true })}\n\n`);
      res.end();
    } catch (err) {
      const status = getHttpStatusForError(err);
      const message = extractErrorMessage(err);
      if (status === 429) {
        console.warn("TTS stream quota limit reached:", message);
      } else {
        console.error("TTS stream error:", message);
      }
      if (!res.headersSent) {
        res.status(status).json({ error: message });
      } else {
        res.write(`data: ${JSON.stringify({ error: message })}\n\n`);
        res.end();
      }
    }
  });

  app.post("/api/audio-translate", async (req, res) => {
    try {
      getGeminiClients();
      const {
        audioBase64,
        mimeType = "audio/mp3",
        targetLanguageLabel,
        targetLanguageCode,
        voiceName = "Kore",
        style = "Clear, warm studio voice-over narrator",
        tone = "narrative",
        generateVoiceOver = true,
        pitchSemitones = 0,
        speakingRate = 1,
        preferVoiceDesign = false,
      } = req.body ?? {};

      if (typeof audioBase64 !== "string" || !audioBase64.trim()) {
        res.status(400).json({ error: "Fichier audio requis." });
        return;
      }
      if (!targetLanguageLabel || !targetLanguageCode) {
        res.status(400).json({ error: "Langue cible requise." });
        return;
      }

      // 1. Transcribe audio with gemini-3.5-transcribe -> gemini-4-hydrogen -> gemini-3.1-flash-lite
      const sourceTranscript = await transcribeAudioWithFallback(
        audioBase64,
        String(mimeType),
        "Transcribe this audio accurately in its original spoken language. Return only the spoken words without timestamps or speaker labels unless clearly spoken."
      );
      if (!sourceTranscript) {
        throw new Error(
          "Impossible de détecter de la parole dans ce fichier audio."
        );
      }

      // 2. Translate transcribed text
      const translation = await translateTextWithGemini({
        text: sourceTranscript,
        sourceLanguage: "auto",
        targetLanguageLabel,
        targetLanguageCode,
        tone,
      });

      // 3. Optionally synthesize downloadable WAV voice-over (graceful degradation on 429 quota)
      let outputAudioBase64: string | undefined;
      let ttsWarning: string | undefined;
      if (generateVoiceOver) {
        try {
          outputAudioBase64 = await synthesizeTtsWav({
            text: translation.translatedText,
            voiceName: String(voiceName),
            style: String(style),
            pitchSemitones: Number(pitchSemitones),
            speakingRate: Number(speakingRate),
            preferVoiceDesign: Boolean(preferVoiceDesign),
          });
        } catch (ttsErr) {
          if (isQuotaError(ttsErr)) {
            ttsWarning = extractErrorMessage(ttsErr);
            console.warn("Audio translate TTS quota reached:", ttsWarning);
          } else {
            throw ttsErr;
          }
        }
      }

      res.json({
        sourceTranscript,
        detectedSourceLanguage: translation.detectedSourceLanguage,
        translatedText: translation.translatedText,
        audioBase64: outputAudioBase64,
        mimeType: outputAudioBase64 ? "audio/wav" : undefined,
        ttsWarning,
      });
    } catch (err) {
      const status = getHttpStatusForError(err);
      const message = extractErrorMessage(err);
      if (status === 429) {
        console.warn("Audio translate quota limit reached:", message);
      } else {
        console.error("Audio translate error:", message);
      }
      res.status(status).json({ error: message });
    }
  });

  // Helper: fetch YouTube metadata + caption tracks
  async function fetchYouTubeMetadata(
    canonicalUrl: string,
    videoId: string,
    options?: { skipCaptionsFetch?: boolean }
  ) {
    let title = `Vidéo YouTube (${videoId})`;
    let author = "Créateur YouTube";
    let thumbnailUrl = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
    let captionTracks: ReturnType<typeof extractYtCaptionTracks> = [];

    const [oembedResult, pageResult] = await Promise.allSettled([
      fetch(
        `https://www.youtube.com/oembed?url=${encodeURIComponent(
          canonicalUrl
        )}&format=json`,
        { signal: AbortSignal.timeout(3500) }
      ),
      options?.skipCaptionsFetch
        ? Promise.resolve(null)
        : fetch(canonicalUrl, {
            headers: {
              "User-Agent":
                "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
              "Accept-Language": "fr-FR,fr;q=0.9,en;q=0.8",
            },
            signal: AbortSignal.timeout(4500),
          }),
    ]);

    if (oembedResult.status === "fulfilled" && oembedResult.value?.ok) {
      try {
        const data = (await oembedResult.value.json()) as {
          title?: string;
          author_name?: string;
          thumbnail_url?: string;
        };
        if (data.title) title = data.title;
        if (data.author_name) author = data.author_name;
        if (data.thumbnail_url) thumbnailUrl = data.thumbnail_url;
      } catch {
        // Fallback to default title/thumbnail
      }
    }

    if (pageResult.status === "fulfilled" && pageResult.value?.ok) {
      try {
        const html = await pageResult.value.text();
        captionTracks = extractYtCaptionTracks(html);
      } catch {
        // Caption tracks optional
      }
    }

    return { title, author, thumbnailUrl, captionTracks };
  }

  // Helper: fetch Facebook public metadata & optional direct MP4 stream
  async function fetchFacebookMetadata(
    canonicalUrl: string,
    options?: { skipStreamSearch?: boolean }
  ) {
    let resolvedUrl = canonicalUrl;
    let title = "Vidéo Facebook";
    let author = "Facebook";
    let thumbnailUrl = "";
    let streamUrl: string | null = null;

    const browserHeaders = {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
      Accept:
        "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
      "Accept-Language": "fr-FR,fr;q=0.9,en-US;q=0.8,en;q=0.7",
      "Sec-Fetch-Mode": "navigate",
    };

    const candidates = [canonicalUrl];
    if (
      !options?.skipStreamSearch &&
      canonicalUrl.includes("www.facebook.com")
    ) {
      candidates.push(
        canonicalUrl.replace("www.facebook.com", "mbasic.facebook.com")
      );
    }

    for (const candidateUrl of candidates) {
      try {
        const res = await fetch(candidateUrl, {
          headers: browserHeaders,
          redirect: "follow",
          signal: AbortSignal.timeout(4500),
        });
        if (res.url && !res.url.includes("/login")) {
          resolvedUrl = res.url;
        }
        if (res.ok) {
          const html = await res.text();
          const parsedMeta = extractFacebookMetadataFromHtml(html, title);
          if (parsedMeta.title && parsedMeta.title !== "Vidéo Facebook") {
            title = parsedMeta.title;
          }
          if (parsedMeta.author) author = parsedMeta.author;
          if (parsedMeta.thumbnailUrl) thumbnailUrl = parsedMeta.thumbnailUrl;
          if (parsedMeta.streamUrl) {
            streamUrl = parsedMeta.streamUrl;
            break;
          }
        }
      } catch {
        // Fallback to embed-only playback if server scraping is blocked
      }
    }

    return {
      canonicalUrl: resolvedUrl,
      title,
      author,
      thumbnailUrl,
      streamUrl,
    };
  }

  // Helper: translate & synthesize time-synchronized voice-over across up to 6 target languages
  async function buildMultiLanguageTracks(params: {
    sourceTranscript: string;
    sourceCues?: BasicTimedCue[];
    targetLanguages: Array<{ code: string; label: string }>;
    voiceName: string;
    style: string;
    tone: string;
    generateVoiceOver: boolean;
    pitchSemitones?: number;
    speakingRate?: number;
    preferVoiceDesign?: boolean;
  }) {
    const capped = params.targetLanguages.slice(0, 6);
    const hasTimedSourceCues =
      Array.isArray(params.sourceCues) && params.sourceCues.length > 0;
    const sourceBlocks = hasTimedSourceCues
      ? mergeTimedCuesIntoBlocks(params.sourceCues!, {
          maxBlocks: 6,
          minGapSec: 0.75,
          maxChars: 260,
        })
      : [];

    const tracks: Array<{
      targetLangCode: string;
      targetLangLabel: string;
      translatedText: string;
      detectedSourceLanguage: string;
      audioBase64?: string;
      mimeType?: string;
      durationSeconds?: number;
      cues: SynchronizedCue[];
    }> = [];

    let detectedSourceLanguage = "Détectée";
    let ttsWarning: string | undefined;

    // Process 2 languages concurrently to stay snappy without bursting 429
    for (let i = 0; i < capped.length; i += 2) {
      const batch = capped.slice(i, i + 2);
      const batchResults = await Promise.all(
        batch.map(async (lang) => {
          let translatedText = "";
          let translatedBlocks: BasicTimedCue[] = [];

          if (sourceBlocks.length > 0) {
            const cuedTranslation = await translateCuesWithGemini({
              blocks: sourceBlocks,
              targetLanguageLabel: lang.label,
              targetLanguageCode: lang.code,
              tone: params.tone,
            });
            detectedSourceLanguage = cuedTranslation.detectedSourceLanguage;
            translatedText = cuedTranslation.translatedText;
            translatedBlocks = cuedTranslation.translatedBlocks;
          } else {
            const translation = await translateTextWithGemini({
              text: params.sourceTranscript,
              sourceLanguage: "auto",
              targetLanguageLabel: lang.label,
              targetLanguageCode: lang.code,
              tone: params.tone,
            });
            detectedSourceLanguage = translation.detectedSourceLanguage;
            translatedText = translation.translatedText;
          }

          let audioBase64: string | undefined;
          let durationSeconds: number | undefined;
          let syncedCues: SynchronizedCue[] = [];

          if (params.generateVoiceOver && !ttsWarning) {
            try {
              if (translatedBlocks.length > 1) {
                const timelineSegments: Array<{
                  startSec: number;
                  pcmSamples: Buffer;
                }> = [];
                let cursorEndSec = 0;

                for (let bIdx = 0; bIdx < translatedBlocks.length; bIdx++) {
                  const block = translatedBlocks[bIdx];
                  const segWavBase64 = await synthesizeTtsWav({
                    text: block.text,
                    voiceName: params.voiceName,
                    style: params.style,
                    pitchSemitones: params.pitchSemitones,
                    speakingRate: params.speakingRate,
                    preferVoiceDesign: params.preferVoiceDesign,
                  });
                  if (!segWavBase64) continue;

                  const placedStart =
                    bIdx === 0
                      ? block.startSec
                      : Math.max(block.startSec, cursorEndSec + 0.05);
                  const nextStart =
                    bIdx + 1 < translatedBlocks.length
                      ? translatedBlocks[bIdx + 1].startSec
                      : null;
                  const targetWindowSec =
                    nextStart !== null && nextStart > placedStart + 0.5
                      ? nextStart - placedStart - 0.06
                      : Math.max(0.9, block.endSec - block.startSec + 0.35);

                  const fitted = await normalizeAndFitWavSegment24k(
                    segWavBase64,
                    targetWindowSec
                  );
                  const placedEnd = placedStart + fitted.durationSec;
                  cursorEndSec = placedEnd;

                  timelineSegments.push({
                    startSec: placedStart,
                    pcmSamples: fitted.pcmSamples,
                  });
                  syncedCues.push(
                    ...splitBlockIntoSynchronizedCues(
                      block.text,
                      placedStart,
                      placedEnd
                    )
                  );
                }

                if (timelineSegments.length > 0) {
                  const masterWav = assembleTimedPcmTracksToWav(
                    timelineSegments,
                    24000
                  );
                  audioBase64 = masterWav.toString("base64");
                  durationSeconds = Math.round(cursorEndSec * 10) / 10;
                }
              } else {
                const startOffset =
                  translatedBlocks.length === 1
                    ? translatedBlocks[0].startSec
                    : 0;
                const rawWav = await synthesizeTtsWav({
                  text: translatedText,
                  voiceName: params.voiceName,
                  style: params.style,
                  pitchSemitones: params.pitchSemitones,
                  speakingRate: params.speakingRate,
                  preferVoiceDesign: params.preferVoiceDesign,
                });
                if (rawWav) {
                  const parsedWav = await normalizeAndFitWavSegment24k(
                    rawWav,
                    null
                  );
                  if (startOffset > 0.25) {
                    const masterWav = assembleTimedPcmTracksToWav(
                      [{ startSec: startOffset, pcmSamples: parsedWav.pcmSamples }],
                      24000
                    );
                    audioBase64 = masterWav.toString("base64");
                  } else {
                    audioBase64 = rawWav;
                  }
                  const placedEnd = startOffset + parsedWav.durationSec;
                  durationSeconds = Math.round(placedEnd * 10) / 10;
                  syncedCues = splitBlockIntoSynchronizedCues(
                    translatedText,
                    startOffset,
                    placedEnd
                  );
                }
              }
            } catch (ttsErr) {
              if (isQuotaError(ttsErr)) {
                ttsWarning = extractErrorMessage(ttsErr);
                console.warn("Multi-language TTS quota reached:", ttsWarning);
              } else {
                throw ttsErr;
              }
            }
          }

          if (syncedCues.length === 0) {
            if (translatedBlocks.length > 0) {
              syncedCues = translatedBlocks.flatMap((block) =>
                splitBlockIntoSynchronizedCues(
                  block.text,
                  block.startSec,
                  block.endSec
                )
              );
            } else {
              const estDur = Math.max(
                3,
                Math.round(
                  (translatedText.split(/\s+/).filter(Boolean).length / 2.4) *
                    10
                ) / 10
              );
              syncedCues = splitBlockIntoSynchronizedCues(
                translatedText,
                0,
                estDur
              );
            }
          }

          return {
            targetLangCode: lang.code,
            targetLangLabel: lang.label,
            translatedText,
            detectedSourceLanguage,
            audioBase64,
            mimeType: audioBase64 ? "audio/wav" : undefined,
            durationSeconds,
            cues: syncedCues,
          };
        })
      );
      tracks.push(...batchResults);
    }

    return { detectedSourceLanguage, tracks, ttsWarning };
  }

  app.get("/api/facebook-stream", async (req, res) => {
    try {
      const rawUrl = String(req.query.url || "").trim();
      if (!isAllowedFacebookCdnUrl(rawUrl)) {
        res.status(400).json({ error: "URL de flux Facebook non autorisée." });
        return;
      }

      const upstreamHeaders: Record<string, string> = {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
      };
      if (typeof req.headers.range === "string") {
        upstreamHeaders.Range = req.headers.range;
      }

      const upstream = await fetch(rawUrl, {
        headers: upstreamHeaders,
        signal: AbortSignal.timeout(15000),
      });

      if (!upstream.ok && upstream.status !== 206) {
        res.status(422).json({
          error: "Le flux vidéo Facebook direct a expiré ou est restreint.",
        });
        return;
      }

      const contentType = upstream.headers.get("content-type") || "video/mp4";
      const contentLength = upstream.headers.get("content-length");
      const contentRange = upstream.headers.get("content-range");
      const acceptRanges = upstream.headers.get("accept-ranges");

      res.status(upstream.status === 206 ? 206 : 200);
      res.setHeader("Content-Type", contentType);
      if (contentLength) res.setHeader("Content-Length", contentLength);
      if (contentRange) res.setHeader("Content-Range", contentRange);
      if (acceptRanges) res.setHeader("Accept-Ranges", acceptRanges);

      const arrayBuffer = await upstream.arrayBuffer();
      res.send(Buffer.from(arrayBuffer));
    } catch (err) {
      res.status(500).json({ error: extractErrorMessage(err) });
    }
  });

  app.post("/api/video-info", async (req, res) => {
    try {
      const { url } = req.body ?? {};
      const parsed = parseVideoUrl(String(url || ""));
      if (!parsed) {
        res.status(400).json({
          error:
            "Lien invalide. Collez une URL YouTube (youtube.com, youtu.be) ou Facebook (facebook.com/watch, /videos, /reel, fb.watch).",
        });
        return;
      }

      if (parsed.platform === "youtube") {
        const meta = await fetchYouTubeMetadata(
          parsed.canonicalUrl,
          parsed.videoId
        );
        res.json({
          platform: "youtube",
          videoId: parsed.videoId,
          canonicalUrl: parsed.canonicalUrl,
          embedUrl: parsed.embedUrl,
          thumbnailUrl: meta.thumbnailUrl,
          title: meta.title,
          author: meta.author,
          availableCaptions: meta.captionTracks.map((t) => ({
            languageCode: t.languageCode,
            name: t.name,
            isAutoGenerated: t.isAutoGenerated,
          })),
          streamUrl: null,
          hasDirectStream: false,
          extractionBlocked: false,
        });
        return;
      }

      const fbMeta = await fetchFacebookMetadata(parsed.canonicalUrl);
      const embedHref = `https://www.facebook.com/plugins/video.php?href=${encodeURIComponent(
        fbMeta.canonicalUrl
      )}&show_text=false&width=1280`;

      res.json({
        platform: "facebook",
        videoId: parsed.videoId,
        canonicalUrl: fbMeta.canonicalUrl,
        embedUrl: embedHref,
        thumbnailUrl: fbMeta.thumbnailUrl,
        title: fbMeta.title,
        author: fbMeta.author,
        availableCaptions: [],
        streamUrl: fbMeta.streamUrl
          ? `/api/facebook-stream?url=${encodeURIComponent(fbMeta.streamUrl)}`
          : null,
        hasDirectStream: Boolean(fbMeta.streamUrl),
        extractionBlocked: !fbMeta.streamUrl,
      });
    } catch (err) {
      console.error("Video info error:", err);
      res.status(500).json({ error: extractErrorMessage(err) });
    }
  });

  app.post("/api/youtube-info", async (req, res) => {
    try {
      const { url } = req.body ?? {};
      const parsed = parseYouTubeUrl(String(url || ""));
      if (!parsed) {
        res.status(400).json({
          error:
            "Lien YouTube invalide. Utilisez une URL youtube.com/watch?v=... ou youtu.be/...",
        });
        return;
      }

      const meta = await fetchYouTubeMetadata(parsed.canonicalUrl, parsed.videoId);
      res.json({
        platform: "youtube",
        videoId: parsed.videoId,
        canonicalUrl: parsed.canonicalUrl,
        embedUrl: `${parsed.embedUrl}?enablejsapi=1&rel=0`,
        thumbnailUrl: meta.thumbnailUrl,
        title: meta.title,
        author: meta.author,
        availableCaptions: meta.captionTracks.map((t) => ({
          languageCode: t.languageCode,
          name: t.name,
          isAutoGenerated: t.isAutoGenerated,
        })),
      });
    } catch (err) {
      console.error("YouTube info error:", err);
      res.status(500).json({ error: extractErrorMessage(err) });
    }
  });

  async function handleVideoUrlTranslate(
    req: express.Request,
    res: express.Response
  ) {
    const tempFiles: string[] = [];
    try {
      getGeminiClients();
      const {
        url,
        targetLanguages,
        voiceName = "Kore",
        style = "Clear, warm studio voice-over narrator",
        tone = "narrative",
        generateVoiceOver = true,
        manualTranscript,
        pitchSemitones = 0,
        speakingRate = 1,
        preferVoiceDesign = false,
      } = req.body ?? {};

      const parsed = parseVideoUrl(String(url || ""));
      if (!parsed) {
        res.status(400).json({
          error:
            "Lien vidéo invalide. Collez une URL YouTube ou Facebook valide.",
        });
        return;
      }

      if (!Array.isArray(targetLanguages) || targetLanguages.length === 0) {
        res.status(400).json({
          error: "Sélectionnez au moins une langue cible.",
        });
        return;
      }

      const validTargets = targetLanguages.filter(
        (l): l is { code: string; label: string } =>
          Boolean(l && typeof l.code === "string" && typeof l.label === "string")
      );

      let sourceTranscript =
        typeof manualTranscript === "string" ? manualTranscript.trim() : "";
      let sourceCues: TimedCue[] = [];
      let title = parsed.platform === "youtube" ? `Vidéo YouTube (${parsed.videoId})` : "Vidéo Facebook";
      let author = parsed.platform === "youtube" ? "Créateur YouTube" : "Facebook";
      let thumbnailUrl = parsed.thumbnailUrl;
      let embedUrl = parsed.embedUrl;
      let streamUrl: string | null = null;

      if (parsed.platform === "youtube") {
        const meta = await fetchYouTubeMetadata(
          parsed.canonicalUrl,
          parsed.videoId,
          { skipCaptionsFetch: Boolean(sourceTranscript) }
        );
        title = meta.title;
        author = meta.author;
        thumbnailUrl = meta.thumbnailUrl;

        const manualTrack = meta.captionTracks.find((t) => !t.isAutoGenerated);
        const anyTrack = manualTrack || meta.captionTracks[0];

        if (!sourceTranscript && manualTrack) {
          try {
            const capRes = await fetch(manualTrack.baseUrl);
            if (capRes.ok) {
              const xml = await capRes.text();
              sourceTranscript = parseTimedTextXml(xml);
              sourceCues = parseTimedTextCues(xml);
            }
          } catch {
            // continue to Gemini video understanding
          }
        }

        if (!sourceTranscript) {
          const { liveAi } = getGeminiClients();
          try {
            let ytTranscribed = "";
            let ytCues: TimedCue[] = [];
            let lastYtErr: unknown;
            for (const model of TEXT_MODEL_CHAIN) {
              try {
                const videoTranscriptResponse = await withRetry(() =>
                  liveAi.models.generateContent({
                    model,
                    contents: [
                      {
                        role: "user",
                        parts: [
                          {
                            fileData: {
                              fileUri: parsed.canonicalUrl,
                            },
                          },
                          {
                            text: [
                              "Listen carefully to the spoken audio track of this YouTube video and transcribe all spoken narration and dialogue verbatim in its original language.",
                              "Provide accurate startSec and endSec timestamps (in seconds) for each spoken phrase matching the video timeline.",
                              "Return only the JSON object.",
                            ].join("\n"),
                          },
                        ],
                      },
                    ],
                    config: {
                      ...(model === "gemini-4-hydrogen"
                        ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
                        : {}),
                      responseMimeType: "application/json",
                      responseSchema: {
                        type: Type.OBJECT,
                        properties: {
                          fullTranscript: { type: Type.STRING },
                          cues: {
                            type: Type.ARRAY,
                            items: {
                              type: Type.OBJECT,
                              properties: {
                                startSec: { type: Type.NUMBER },
                                endSec: { type: Type.NUMBER },
                                text: { type: Type.STRING },
                              },
                              required: ["startSec", "endSec", "text"],
                            },
                          },
                        },
                        required: ["fullTranscript", "cues"],
                      },
                    },
                  })
                );
                const parsedYt = JSON.parse(
                  (videoTranscriptResponse.text ?? "{}").trim()
                ) as {
                  fullTranscript?: string;
                  cues?: Array<{ startSec?: number; endSec?: number; text?: string }>;
                };
                ytCues = (parsedYt.cues || [])
                  .map((c) => ({
                    startSec: Math.max(0, Number(c.startSec) || 0),
                    endSec: Math.max(0, Number(c.endSec) || 0),
                    text: String(c.text || "").trim(),
                  }))
                  .filter((c) => c.text.length > 0 && c.endSec > c.startSec);
                ytTranscribed =
                  parsedYt.fullTranscript?.trim() ||
                  ytCues.map((c) => c.text).join(" ");
                if (ytTranscribed) break;
              } catch (err) {
                lastYtErr = err;
                const msg = err instanceof Error ? err.message : String(err);
                if (
                  isOverloadedError(err) ||
                  isQuotaError(err) ||
                  msg.includes("404")
                ) {
                  continue;
                }
                throw err;
              }
            }
            if (!ytTranscribed && lastYtErr) {
              throw lastYtErr;
            }
            sourceTranscript = ytTranscribed;
            if (ytCues.length > 0) {
              sourceCues = ytCues;
            }
          } catch (ytErr) {
            console.warn(
              "Gemini YouTube fileData fallback to TimedText:",
              extractErrorMessage(ytErr)
            );
            if (anyTrack) {
              const capRes = await fetch(anyTrack.baseUrl);
              if (capRes.ok) {
                const xml = await capRes.text();
                sourceTranscript = parseTimedTextXml(xml);
                sourceCues = parseTimedTextCues(xml);
              }
            }
            if (!sourceTranscript) {
              throw ytErr;
            }
          }
        }

        if (!sourceTranscript) {
          throw new Error(
            "Impossible d'extraire les paroles de cette vidéo YouTube (vidéo privée, sans paroles ou restreinte)."
          );
        }
      } else {
        // Facebook video URL
        const fbMeta = await fetchFacebookMetadata(parsed.canonicalUrl, {
          skipStreamSearch: Boolean(sourceTranscript),
        });
        title = fbMeta.title;
        author = fbMeta.author;
        thumbnailUrl = fbMeta.thumbnailUrl;
        embedUrl = `https://www.facebook.com/plugins/video.php?href=${encodeURIComponent(
          fbMeta.canonicalUrl
        )}&show_text=false&width=1280`;
        if (fbMeta.streamUrl) {
          streamUrl = `/api/facebook-stream?url=${encodeURIComponent(
            fbMeta.streamUrl
          )}`;
        }

        if (!sourceTranscript) {
          if (!fbMeta.streamUrl) {
            res.status(422).json({
              code: "FACEBOOK_EXTRACTION_BLOCKED",
              embedUrl,
              title,
              error:
                "Facebook restreint l'extraction automatique de l'audio sur ce lien. Le lecteur vidéo reste affiché : collez la transcription ci-dessous ou importez le fichier MP4 pour générer la voix traduite.",
            });
            return;
          }

          const streamRes = await fetch(fbMeta.streamUrl, {
            headers: {
              "User-Agent":
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
            },
            signal: AbortSignal.timeout(25000),
          });
          if (!streamRes.ok) {
            res.status(422).json({
              code: "FACEBOOK_EXTRACTION_BLOCKED",
              embedUrl,
              title,
              error:
                "Impossible de télécharger la piste audio Facebook directement. Collez la transcription manuelle ou importez le fichier vidéo MP4.",
            });
            return;
          }

          const rawVideoBuf = Buffer.from(await streamRes.arrayBuffer());
          const id = crypto.randomUUID();
          const fbVideoPath = path.join(os.tmpdir(), `voxtrad-fb-${id}.mp4`);
          const fbMp3Path = path.join(os.tmpdir(), `voxtrad-fb-${id}.mp3`);
          tempFiles.push(fbVideoPath, fbMp3Path);

          await fs.promises.writeFile(fbVideoPath, rawVideoBuf);
          await execFileAsync("ffmpeg", [
            "-y",
            "-i",
            fbVideoPath,
            "-t",
            "480",
            "-vn",
            "-ac",
            "1",
            "-ar",
            "16000",
            "-b:a",
            "64k",
            fbMp3Path,
          ]);
          const mp3Buf = await fs.promises.readFile(fbMp3Path);
          const fbTranscribed = await transcribeAudioWithCuesFallback(
            mp3Buf.toString("base64"),
            "audio/mp3"
          );
          sourceTranscript = fbTranscribed.transcript;
          sourceCues = fbTranscribed.cues;
        }
      }

      const { detectedSourceLanguage, tracks, ttsWarning } =
        await buildMultiLanguageTracks({
          sourceTranscript,
          sourceCues,
          targetLanguages: validTargets,
          voiceName: String(voiceName),
          style: String(style),
          tone: String(tone),
          generateVoiceOver: Boolean(generateVoiceOver),
          pitchSemitones: Number(pitchSemitones),
          speakingRate: Number(speakingRate),
          preferVoiceDesign: Boolean(preferVoiceDesign),
        });

      res.json({
        platform: parsed.platform,
        videoId: parsed.videoId,
        embedUrl,
        streamUrl,
        title,
        author,
        thumbnailUrl,
        sourceTranscript,
        sourceCues,
        detectedSourceLanguage,
        tracks,
        ttsWarning,
      });
    } catch (err) {
      const status = getHttpStatusForError(err);
      const message = extractErrorMessage(err);
      if (isOverloadedError(err) || status === 429) {
        console.warn("Video URL translate temporary capacity limit:", message);
      } else {
        console.error("Video URL translate error:", message);
      }
      res.status(status).json({ error: message });
    } finally {
      for (const f of tempFiles) {
        fs.promises.unlink(f).catch(() => {});
      }
    }
  }

  app.post("/api/video-url-translate", handleVideoUrlTranslate);
  app.post("/api/youtube-translate", handleVideoUrlTranslate);

  // Extract audio track from an uploaded video file, transcribe, and generate multi-language voice-over tracks
  app.post(
    "/api/video-extract-translate",
    express.raw({ type: "application/octet-stream", limit: "100mb" }),
    async (req, res) => {
      const tempFiles: string[] = [];
      try {
        getGeminiClients();
        const bodyBuf = Buffer.isBuffer(req.body) ? req.body : Buffer.from([]);
        const { metadata, binaryData } = unpackBinaryPayload<{
          filename?: string;
          targetLanguages?: Array<{ code: string; label: string }>;
          voiceName?: string;
          style?: string;
          tone?: string;
          generateVoiceOver?: boolean;
          pitchSemitones?: number;
          speakingRate?: number;
          preferVoiceDesign?: boolean;
        }>(new Uint8Array(bodyBuf));

        if (!binaryData.byteLength) {
          res.status(400).json({ error: "Fichier vidéo manquant." });
          return;
        }
        if (
          !Array.isArray(metadata.targetLanguages) ||
          metadata.targetLanguages.length === 0
        ) {
          res.status(400).json({ error: "Sélectionnez au moins une langue cible." });
          return;
        }

        const id = crypto.randomUUID();
        const rawExt = path.extname(metadata.filename || ".mp4").toLowerCase();
        const safeExt = [".mp4", ".mov", ".webm", ".mkv", ".avi", ".m4v"].includes(
          rawExt
        )
          ? rawExt
          : ".mp4";
        const videoPath = path.join(os.tmpdir(), `voxtrad-in-${id}${safeExt}`);
        const mp3Path = path.join(os.tmpdir(), `voxtrad-ext-${id}.mp3`);
        tempFiles.push(videoPath, mp3Path);

        await fs.promises.writeFile(videoPath, binaryData);

        await execFileAsync("ffmpeg", [
          "-y",
          "-i",
          videoPath,
          "-vn",
          "-ac",
          "1",
          "-ar",
          "16000",
          "-b:a",
          "64k",
          mp3Path,
        ]);

        const mp3Buffer = await fs.promises.readFile(mp3Path);
        const extracted = await transcribeAudioWithCuesFallback(
          mp3Buffer.toString("base64"),
          "audio/mp3"
        );
        const sourceTranscript = extracted.transcript;
        if (!sourceTranscript) {
          throw new Error(
            "Aucune piste vocale détectée dans ce fichier vidéo."
          );
        }

        const { detectedSourceLanguage, tracks, ttsWarning } =
          await buildMultiLanguageTracks({
            sourceTranscript,
            sourceCues: extracted.cues,
            targetLanguages: metadata.targetLanguages,
            voiceName: String(metadata.voiceName || "Kore"),
            style: String(
              metadata.style || "Clear, warm studio voice-over narrator"
            ),
            tone: String(metadata.tone || "narrative"),
            generateVoiceOver: metadata.generateVoiceOver !== false,
            pitchSemitones: Number(metadata.pitchSemitones ?? 0),
            speakingRate: Number(metadata.speakingRate ?? 1),
            preferVoiceDesign: Boolean(metadata.preferVoiceDesign),
          });

        res.json({
          sourceTranscript,
          sourceCues: extracted.cues,
          detectedSourceLanguage,
          tracks,
          ttsWarning,
        });
      } catch (err) {
        const status = getHttpStatusForError(err);
        const message = extractErrorMessage(err);
        if (isOverloadedError(err) || status === 429) {
          console.warn(
            "Video extract-translate temporary capacity limit:",
            message
          );
        } else {
          console.error("Video extract-translate error:", message);
        }
        res.status(status).json({ error: message });
      } finally {
        for (const f of tempFiles) {
          fs.promises.unlink(f).catch(() => {});
        }
      }
    }
  );

  // Integrate (mux) a translated audio track directly into a video file (.mp4)
  app.post(
    "/api/video-mux",
    express.raw({ type: "application/octet-stream", limit: "100mb" }),
    async (req, res) => {
      const tempFiles: string[] = [];
      try {
        const bodyBuf = Buffer.isBuffer(req.body) ? req.body : Buffer.from([]);
        const { metadata, binaryData } = unpackBinaryPayload<{
          filename?: string;
          audioFilename?: string;
          audioBase64?: string;
          mixMode?: "replace" | "duck";
        }>(new Uint8Array(bodyBuf));

        if (!binaryData.byteLength) {
          res.status(400).json({ error: "Fichier vidéo manquant." });
          return;
        }
        if (!metadata.audioBase64) {
          res.status(400).json({ error: "Piste audio traduite manquante." });
          return;
        }

        const id = crypto.randomUUID();
        const rawExt = path.extname(metadata.filename || ".mp4").toLowerCase();
        const safeExt = [".mp4", ".mov", ".webm", ".mkv", ".m4v"].includes(rawExt)
          ? rawExt
          : ".mp4";
        const rawAudioExt = path
          .extname(metadata.audioFilename || ".wav")
          .toLowerCase();
        const safeAudioExt = [
          ".wav",
          ".mp3",
          ".m4a",
          ".aac",
          ".ogg",
          ".flac",
        ].includes(rawAudioExt)
          ? rawAudioExt
          : ".wav";
        const videoPath = path.join(os.tmpdir(), `voxtrad-vid-${id}${safeExt}`);
        const audioPath = path.join(
          os.tmpdir(),
          `voxtrad-vo-${id}${safeAudioExt}`
        );
        const outPath = path.join(os.tmpdir(), `voxtrad-out-${id}.mp4`);
        tempFiles.push(videoPath, audioPath, outPath);

        await fs.promises.writeFile(videoPath, binaryData);
        await fs.promises.writeFile(
          audioPath,
          Buffer.from(metadata.audioBase64, "base64")
        );

        // Detect whether input video has an audio stream
        let hasOriginalAudio = false;
        try {
          const { stdout } = await execFileAsync("ffprobe", [
            "-v",
            "error",
            "-select_streams",
            "a",
            "-show_entries",
            "stream=index",
            "-of",
            "csv=p=0",
            videoPath,
          ]);
          hasOriginalAudio = stdout.trim().length > 0;
        } catch {
          hasOriginalAudio = false;
        }

        const shouldDuck = metadata.mixMode === "duck" && hasOriginalAudio;

        const runMux = async (videoCodecArgs: string[]) => {
          const args: string[] = ["-y", "-i", videoPath, "-i", audioPath];
          if (shouldDuck) {
            args.push(
              "-filter_complex",
              "[0:a]volume=0.15[orig];[1:a]volume=1.0[vo];[orig][vo]amix=inputs=2:duration=longest:dropout_transition=2[aout]",
              "-map",
              "0:v:0",
              "-map",
              "[aout]"
            );
          } else {
            args.push("-map", "0:v:0", "-map", "1:a:0");
          }
          args.push(
            ...videoCodecArgs,
            "-c:a",
            "aac",
            "-b:a",
            "192k",
            "-movflags",
            "+faststart",
            outPath
          );
          await execFileAsync("ffmpeg", args);
        };

        try {
          await runMux(["-c:v", "copy"]);
        } catch {
          // If input video codec isn't MP4-compatible (e.g. VP9 webm), transcode video cleanly
          await runMux(["-c:v", "libx264", "-preset", "veryfast", "-crf", "23"]);
        }

        const outBuffer = await fs.promises.readFile(outPath);
        res.setHeader("Content-Type", "video/mp4");
        res.setHeader(
          "Content-Disposition",
          'attachment; filename="voxtrad-video-doublee.mp4"'
        );
        res.send(outBuffer);
      } catch (err) {
        console.error("Video mux error:", err);
        res.status(500).json({ error: extractErrorMessage(err) });
      } finally {
        for (const f of tempFiles) {
          fs.promises.unlink(f).catch(() => {});
        }
      }
    }
  );

  const server = http.createServer(app);

  // WebSocket bridge for Real-Time Speech-to-Speech Translation (gemini-3.5-live-translate-preview)
  const wss = new WebSocketServer({ noServer: true });

  server.on("upgrade", (request, socket, head) => {
    const reqUrl = new URL(
      request.url || "/",
      `http://${request.headers.host || "localhost"}`
    );
    if (reqUrl.pathname === "/api/live-translate") {
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit("connection", ws, request);
      });
    } else {
      // Leave Vite HMR or other upgrade paths untouched if not ours
      if (!reqUrl.pathname.startsWith("/api/")) {
        return;
      }
      socket.destroy();
    }
  });

  wss.on("connection", async (clientWs, request) => {
    const reqUrl = new URL(
      request.url || "/",
      `http://${request.headers.host || "localhost"}`
    );
    const targetLanguageCode =
      reqUrl.searchParams.get("targetLanguageCode") || "en";
    const echoTargetLanguage =
      reqUrl.searchParams.get("echoTargetLanguage") === "true";

    let liveSession: Awaited<ReturnType<GoogleGenAI["live"]["connect"]>> | null = null;
    let isClosed = false;
    const pendingAudioQueue: string[] = [];

    const safeSend = (payload: Record<string, unknown>) => {
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(JSON.stringify(payload));
      }
    };

    clientWs.on("message", (raw) => {
      if (isClosed) return;
      try {
        const parsed = JSON.parse(raw.toString()) as { audio?: string };
        if (parsed.audio) {
          if (liveSession) {
            liveSession.sendRealtimeInput({
              audio: { data: parsed.audio, mimeType: "audio/pcm;rate=16000" },
            });
          } else {
            pendingAudioQueue.push(parsed.audio);
            if (pendingAudioQueue.length > 50) {
              pendingAudioQueue.shift();
            }
          }
        }
      } catch (err) {
        console.error("Live WS client message parse error:", err);
      }
    });

    clientWs.on("close", () => {
      isClosed = true;
      if (liveSession) {
        try {
          liveSession.close();
        } catch {
          // ignore close errors
        }
        liveSession = null;
      }
    });

    try {
      const { liveAi } = getGeminiClients();
      liveSession = await liveAi.live.connect({
        model: "gemini-3.5-live-translate-preview",
        config: {
          responseModalities: [Modality.AUDIO],
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          translationConfig: {
            targetLanguageCode,
            echoTargetLanguage,
          },
        },
        callbacks: {
          onopen: () => {
            safeSend({ type: "ready", targetLanguageCode });
          },
          onmessage: (message: LiveServerMessage) => {
            const content = message.serverContent;
            if (content?.inputTranscription?.text) {
              safeSend({
                type: "inputTranscript",
                text: content.inputTranscription.text,
              });
            }
            if (content?.outputTranscription?.text) {
              safeSend({
                type: "outputTranscript",
                text: content.outputTranscription.text,
              });
            }
            for (const part of content?.modelTurn?.parts ?? []) {
              if (part.inlineData?.data) {
                safeSend({
                  type: "audio",
                  audio: part.inlineData.data,
                });
              }
            }
            if (content?.interrupted) {
              safeSend({ type: "interrupted" });
            }
            if (content?.turnComplete) {
              safeSend({ type: "turnComplete" });
            }
          },
          onerror: (err: unknown) => {
            console.error("Gemini Live session error:", extractErrorMessage(err));
            safeSend({
              type: "error",
              error: extractErrorMessage(err),
            });
          },
          onclose: (event?: { code?: number; reason?: string }) => {
            if (!isClosed) {
              safeSend({
                type: "closed",
                code: event?.code,
                reason: event?.reason,
              });
            }
          },
        },
      });

      if (isClosed && liveSession) {
        liveSession.close();
        liveSession = null;
        return;
      }

      // Flush any initial mic chunks queued while connecting
      while (pendingAudioQueue.length > 0 && liveSession) {
        const chunk = pendingAudioQueue.shift();
        if (chunk) {
          liveSession.sendRealtimeInput({
            audio: { data: chunk, mimeType: "audio/pcm;rate=16000" },
          });
        }
      }
    } catch (err) {
      console.error("Failed to connect Gemini Live:", err);
      safeSend({
        type: "error",
        error: extractErrorMessage(err),
      });
      clientWs.close();
    }
  });

  // Ensure unmatched /api/* routes and middleware errors (413, SyntaxError) always return JSON, never HTML
  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "Point d'accès API introuvable." });
  });

  app.use(
    "/api",
    (
      err: {
        status?: number;
        statusCode?: number;
        type?: string;
        message?: string;
      },
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction
    ) => {
      const rawStatus = err.status || err.statusCode || 500;
      const status = [403, 502, 503, 504].includes(rawStatus) ? 500 : rawStatus;
      if (err.type === "entity.too.large" || status === 413) {
        res.status(413).json({
          error:
            "Le fichier envoyé est trop volumineux pour le serveur (max 28 Mo).",
        });
        return;
      }
      res.status(status).json({ error: extractErrorMessage(err) });
    }
  );

  if (!isProduction) {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, "dist");
    app.use(express.static(distDir));
    app.get("/{*path}", (req, res) => {
      const indexPath = path.join(distDir, "index.html");
      try {
        const baseUrl = resolvePublicBaseUrl(req);
        const mode = modeFromPathname(req.path);
        const meta = MODE_SEO_MAP[mode] || MODE_SEO_MAP.text;
        const canonicalUrl = `${baseUrl}${meta.path}`;
        const ogImageUrl = `${baseUrl}${OG_BANNER_PATH}`;

        let html = fs.readFileSync(indexPath, "utf8");
        html = html
          .replace(/<title>[\s\S]*?<\/title>/i, `<title>${escapeHtmlAttr(meta.title)}</title>`)
          .replace(
            /<meta\s+name="description"[^>]*>/i,
            `<meta name="description" content="${escapeHtmlAttr(meta.description)}" />`
          )
          .replace(
            /<meta\s+name="robots"[^>]*>/i,
            `<meta name="robots" content="${escapeHtmlAttr(meta.robots)}" />`
          )
          .replace(
            /<\/head>/i,
            `  <link rel="canonical" href="${escapeHtmlAttr(canonicalUrl)}" />\n  </head>`
          )
          .replace(
            /<meta\s+property="og:url"[^>]*>/i,
            `<meta property="og:url" content="${escapeHtmlAttr(canonicalUrl)}" />`
          )
          .replace(
            /<meta\s+property="og:title"[^>]*>/i,
            `<meta property="og:title" content="${escapeHtmlAttr(meta.title)}" />`
          )
          .replace(
            /<meta\s+property="og:description"[^>]*>/i,
            `<meta property="og:description" content="${escapeHtmlAttr(meta.description)}" />`
          )
          .replace(
            /<meta\s+property="og:image"\s+content="[^"]*"[^>]*>/i,
            `<meta property="og:image" content="${escapeHtmlAttr(ogImageUrl)}" />`
          )
          .replace(
            /<meta\s+name="twitter:title"[^>]*>/i,
            `<meta name="twitter:title" content="${escapeHtmlAttr(meta.title)}" />`
          )
          .replace(
            /<meta\s+name="twitter:description"[^>]*>/i,
            `<meta name="twitter:description" content="${escapeHtmlAttr(meta.description)}" />`
          )
          .replace(
            /<meta\s+name="twitter:image"[^>]*>/i,
            `<meta name="twitter:image" content="${escapeHtmlAttr(ogImageUrl)}" />`
          );

        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.send(html);
      } catch {
        res.sendFile(indexPath);
      }
    });
  }

  server.listen(PORT, HOST, () => {
    console.log(`VoxTrad Studio server listening on http://${HOST}:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error("Fatal server startup error:", err);
  process.exit(1);
});
