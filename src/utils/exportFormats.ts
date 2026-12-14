/**
 * Pure text, subtitle (.srt), and metadata export utilities.
 */

export function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

export function estimateSpeechDurationSeconds(text: string): number {
  const words = countWords(text);
  if (words === 0) return 0;
  // Average studio voice-over pace ~145 words/minute (~2.4 words/sec)
  return Math.max(1.5, Number((words / 2.4).toFixed(1)));
}

export function formatSrtTimestamp(ms: number): string {
  const clamped = Math.max(0, Math.round(ms));
  const hours = Math.floor(clamped / 3600000);
  const minutes = Math.floor((clamped % 3600000) / 60000);
  const seconds = Math.floor((clamped % 60000) / 1000);
  const millis = clamped % 1000;

  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(
    2,
    "0"
  )}:${String(seconds).padStart(2, "0")},${String(millis).padStart(3, "0")}`;
}

export function splitTextIntoSubtitleCues(text: string): string[] {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return [];

  // Split first by sentence boundaries, then wrap long sentences at ~84 chars
  const sentences = normalized.split(/(?<=[.!?…])\s+/);
  const cues: string[] = [];

  for (const sentence of sentences) {
    if (sentence.length <= 84) {
      cues.push(sentence);
      continue;
    }
    const words = sentence.split(" ");
    let current = "";
    for (const word of words) {
      if (!current) {
        current = word;
      } else if (current.length + 1 + word.length <= 84) {
        current += ` ${word}`;
      } else {
        cues.push(current);
        current = word;
      }
    }
    if (current) cues.push(current);
  }

  return cues;
}

export function generateSrtExport(
  text: string,
  totalDurationSeconds?: number
): string {
  const cues = splitTextIntoSubtitleCues(text);
  if (cues.length === 0) return "";

  const totalMs = Math.max(
    cues.length * 1500,
    Math.round(
      (totalDurationSeconds && totalDurationSeconds > 0
        ? totalDurationSeconds
        : estimateSpeechDurationSeconds(text)) * 1000
    )
  );

  const totalChars = cues.reduce((sum, cue) => sum + cue.length, 0) || 1;
  let cursorMs = 0;

  return cues
    .map((cue, index) => {
      const share = cue.length / totalChars;
      const cueDurationMs =
        index === cues.length - 1
          ? Math.max(800, totalMs - cursorMs)
          : Math.max(900, Math.round(totalMs * share));
      const start = formatSrtTimestamp(cursorMs);
      const end = formatSrtTimestamp(cursorMs + cueDurationMs);
      cursorMs += cueDurationMs;
      return `${index + 1}\n${start} --> ${end}\n${cue}`;
    })
    .join("\n\n");
}

export interface ExportableTranslation {
  sourceText: string;
  translatedText: string;
  sourceLangLabel: string;
  targetLangLabel: string;
  voiceName?: string;
  styleLabel?: string;
  createdAt: string;
}

export function generateTxtExport(entry: ExportableTranslation): string {
  const lines = [
    `VOXTRAD STUDIO — EXPORT DE TRADUCTION`,
    `Date : ${new Date(entry.createdAt).toLocaleString("fr-FR")}`,
    `Langue source : ${entry.sourceLangLabel}`,
    `Langue cible : ${entry.targetLangLabel}`,
  ];
  if (entry.voiceName) {
    lines.push(
      `Voix off : ${entry.voiceName}${
        entry.styleLabel ? ` (${entry.styleLabel})` : ""
      }`
    );
  }
  lines.push(
    "",
    "--- TEXTE TRADUIT ---",
    entry.translatedText.trim(),
    "",
    "--- TEXTE SOURCE ---",
    entry.sourceText.trim(),
    ""
  );
  return lines.join("\n");
}

export function slugifyFilename(value: string, fallback = "voxtrad"): string {
  const cleaned = value
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36);
  return cleaned || fallback;
}
